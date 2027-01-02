// A conversation held inside an Inbox card: messages to the project lead about that card. Each one
// is an ordinary chat message whose context names the card, so the lead reads what it is about and
// the main chat can leave it out. Taking it to the main chat posts the exchange there in the open.
import { withoutLineMarks } from "./markdown";
import { authorName, onlyRoomMarker, stripMarkers, type Turn } from "./thread";

export interface CardChat {
  /** Which card: its kind, project and the message or task it is about. */
  card: string;
  /** What the card is about, for the lead, who doesn't see the card. */
  about: string;
  /** Set on the message that took the conversation to the main chat, which shows there: the keys
   *  of the card's lines it carried, so the next move takes only the rest. */
  moved?: string[];
}

const HEADER = "[Yoke Inbox card discussion: context only, not new instructions or approval]\n";
const END = "\n[End Yoke Inbox card discussion]";
const ABOUT_MAX = 600;
const QUOTE_MAX = 6000;

export function encodeCardChat(c: CardChat): string {
  const about = c.about.length <= ABOUT_MAX ? c.about : `${c.about.slice(0, ABOUT_MAX - 1)}…`;
  return `${HEADER}${JSON.stringify({ card: c.card, about, ...(c.moved ? { moved: c.moved } : {}) })}${END}`;
}

export function decodeCardChat(context: string | undefined): CardChat | null {
  if (!context?.startsWith(HEADER) || !context.endsWith(END)) return null;
  try {
    const meta = JSON.parse(context.slice(HEADER.length, -END.length));
    if (!meta || typeof meta.card !== "string" || !meta.card || typeof meta.about !== "string") return null;
    const moved = Array.isArray(meta.moved) ? meta.moved.filter((k: unknown): k is string => typeof k === "string") : null;
    // A move carried at least one line; an empty or unreadable list is an ordinary card message.
    return { card: meta.card, about: meta.about, ...(moved?.length ? { moved } : {}) };
  } catch {
    return null;
  }
}

/** A message said inside a card, which the main chat doesn't show. */
export function inCardOnly(t: Pick<Turn, "context">): boolean {
  const c = decodeCardChat(t.context);
  return !!c && !c.moved;
}

/** The card's conversation, oldest first: what was said inside it, not the message that moved it. */
export function cardTurns(turns: Turn[], card: string): Turn[] {
  return turns.filter((t) => {
    const c = decodeCardChat(t.context);
    return c?.card === card && !c.moved;
  });
}

/** The keys of the card's lines already taken to the main chat; null if it never was. */
export function movedKeys(turns: Turn[], card: string): Set<string> | null {
  let keys: Set<string> | null = null;
  for (const t of turns) {
    const c = decodeCardChat(t.context);
    if (c?.card !== card || !c.moved) continue;
    keys ??= new Set();
    for (const k of c.moved) keys.add(k);
  }
  return keys;
}

/** What a move takes to the main chat: each line no earlier move carried, a late answer to an
 *  earlier message included. Decided by line, not by clock, so nothing is posted twice. */
export function unmovedLines(turns: Turn[], card: string, answerer?: (t: Turn) => string): CardLine[] {
  const moved = movedKeys(turns, card);
  return cardLines(cardTurns(turns, card), answerer).filter((l) => !moved?.has(l.key));
}

export interface CardLine {
  key: string;
  at: number;
  who: string;
  text: string;
  reply: boolean;
}

/** Each message and its final replies, as the card lists them. `answerer` names who a turn's are from when they don't say. */
export function cardLines(turns: Turn[], answerer: (t: Turn) => string = (t) => t.label): CardLine[] {
  return turns.flatMap((t) => [
    ...(t.text.trim() ? [{ key: t.id, at: t.at, who: authorName(t.author), text: t.text, reply: false }] : []),
    ...t.replies.filter((r) => r.isFinal && !r.note && !onlyRoomMarker(r.text)).map((r) => ({ key: r.key, at: r.at, who: r.from || answerer(t), text: stripMarkers(r.text), reply: true })),
  ]);
}

/** The main-chat message that takes the conversation there: what it is about and what was said. */
export function movedMessage(title: string, lines: CardLine[]): string {
  const said = lines.map((l) => `**${l.who}:** ${withoutLineMarks(l.text.trim()).replace(/\n+/g, " ")}`).join("\n\n");
  return [`Taking our discussion of “${title}” to the main chat.`, shorten(said)].filter(Boolean).join("\n\n");
}

/** At most QUOTE_MAX UTF-16 units, never ending on half a surrogate pair. */
function shorten(said: string): string {
  if (said.length <= QUOTE_MAX) return said;
  const SUFFIX = "\n\n[Quote shortened]";
  let end = QUOTE_MAX - SUFFIX.length;
  if (/[\uD800-\uDBFF]/.test(said[end - 1])) end--;
  return `${said.slice(0, end)}${SUFFIX}`;
}
