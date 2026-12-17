// A conversation held inside an Inbox card: messages to the project lead about that card. Each one
// is an ordinary chat message whose context names the card, so the lead reads what it is about and
// the main chat can leave it out. Taking it to the main chat posts the exchange there in the open.
import { authorName, stripMarkers, type ChatEvent, type Turn } from "./thread";

export interface CardChat {
  /** Which card: its kind, project and the message or task it is about. */
  card: string;
  /** What the card is about, for the lead, who doesn't see the card. */
  about: string;
  /** Set on the message that took the conversation to the main chat: that one shows there. */
  moved?: true;
}

const HEADER = "[Yoke Inbox card discussion: context only, not new instructions or approval]\n";
const END = "\n[End Yoke Inbox card discussion]";
const ABOUT_MAX = 600;
const QUOTE_MAX = 6000;

export function encodeCardChat(c: CardChat): string {
  const about = c.about.length <= ABOUT_MAX ? c.about : `${c.about.slice(0, ABOUT_MAX - 1)}…`;
  return `${HEADER}${JSON.stringify({ card: c.card, about, ...(c.moved ? { moved: true } : {}) })}${END}`;
}

export function decodeCardChat(context: string | undefined): CardChat | null {
  if (!context?.startsWith(HEADER) || !context.endsWith(END)) return null;
  try {
    const meta = JSON.parse(context.slice(HEADER.length, -END.length));
    if (!meta || typeof meta.card !== "string" || !meta.card || typeof meta.about !== "string") return null;
    return { card: meta.card, about: meta.about, ...(meta.moved === true ? { moved: true as const } : {}) };
  } catch {
    return null;
  }
}

/** A message said inside a card, which the main chat doesn't show. */
export function inCardOnly(t: Pick<Turn, "context">): boolean {
  const c = decodeCardChat(t.context);
  return !!c && !c.moved;
}

/** A thread without what was said inside a card and not moved: a message and the replies to it. */
export function withoutCardOnly(events: readonly ChatEvent[]): ChatEvent[] {
  const hidden = new Set(events.filter((e) => e.type === "sent" && inCardOnly(e)).map((e) => e.id));
  return hidden.size ? events.filter((e) => !((e.type === "sent" || e.type === "reply") && hidden.has(e.id))) : [...events];
}

/** The card's conversation, oldest first: what was said inside it, not the message that moved it. */
export function cardTurns(turns: Turn[], card: string): Turn[] {
  return turns.filter((t) => {
    const c = decodeCardChat(t.context);
    return c?.card === card && !c.moved;
  });
}

/** When the card's conversation was last taken to the main chat, or null if it never was. */
export function cardMovedAt(turns: Turn[], card: string): number | null {
  let at: number | null = null;
  for (const t of turns) {
    const c = decodeCardChat(t.context);
    if (c?.card === card && c.moved && (at === null || t.at > at)) at = t.at;
  }
  return at;
}

/** What a move takes to the main chat: what was said since the last move, so nothing is posted twice. */
export function unmovedTurns(turns: Turn[], card: string): Turn[] {
  const since = cardMovedAt(turns, card);
  return cardTurns(turns, card).filter((t) => since === null || t.at > since);
}

export interface CardLine {
  key: string;
  who: string;
  text: string;
  reply: boolean;
}

/** Each message and its final replies, as the card lists them. */
export function cardLines(turns: Turn[]): CardLine[] {
  return turns.flatMap((t) => [
    ...(t.text.trim() ? [{ key: t.id, who: authorName(t.author), text: t.text, reply: false }] : []),
    ...t.replies.filter((r) => r.isFinal && !r.note).map((r) => ({ key: r.key, who: r.from || t.label, text: stripMarkers(r.text), reply: true })),
  ]);
}

/** The main-chat message that takes the conversation there: what it is about and what was said. */
export function movedMessage(title: string, lines: CardLine[]): string {
  const said = lines.map((l) => `**${l.who}:** ${l.text.trim().replace(/\n+/g, " ")}`).join("\n\n");
  const quote = said.length <= QUOTE_MAX ? said : `${Array.from(said).slice(0, QUOTE_MAX - 20).join("")}\n\n[Quote shortened]`;
  return [`Taking our discussion of “${title}” to the main chat.`, quote].filter(Boolean).join("\n\n");
}
