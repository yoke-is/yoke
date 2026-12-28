// Match the folded thread's display anchors back to durable source events.
import { authorName, eventKey, eventOf, readPart, stripMarkers, turns, type ChatEvent, type ReplyPart, type Turn } from "./thread";
import type { AgentChat } from "./agentChatLogic";
import { AGENT_LINE } from "./epicDiscussionLogic";
import { parseMarkdown } from "./markdown";
import { quoteText, compactQuote, MAX_QUOTE, type ReplyReference } from "./replyLogic";

/** `from` is null for an answer that doesn't say: who answers `turn` is named when asked. */
type Row = Omit<ReplyReference, "text" | "from"> & { from: string | null; anchor: string; turn: Turn; part: Turn | ReplyPart };

const fingerprint = (text: string): string => {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return `${text.length}:${hash >>> 0}`;
};
/** A thread's turns by message id, once folded, and the sources read from them so far. */
interface Index { turns: Map<string, Turn[]>; rows: Map<string, Row[]> }
const cached = new WeakMap<ChatEvent[], Index>();
/** Thread updates replace the event array; share its index across rendered quotes. */
function indexOf(events: ChatEvent[]): Index {
  const found = cached.get(events);
  if (found) return found;
  const index: Index = { turns: new Map(), rows: new Map() };
  for (const turn of turns(events)) {
    const bucket = index.turns.get(turn.id);
    if (bucket) bucket.push(turn);
    else index.turns.set(turn.id, [turn]);
  }
  cached.set(events, index);
  return index;
}

/** The sources of the turns `id` names. A drawn message asks for its own several times a draw, so
 *  a long thread's other messages are never looked at. */
function rowsOf(events: ChatEvent[], id: string): Row[] {
  const index = indexOf(events);
  const found = index.rows.get(id);
  if (found) return found;
  const result: Row[] = [];
  for (const turn of index.turns.get(id) ?? []) {
    if (!turn.posted) result.push({ id, source: `message|${id}`, from: authorName(turn.author), turn, part: turn, anchor: id });
    turn.replies.forEach((part, n) => {
      if (part.note) return;
      const event = eventOf(part);
      if (event?.type !== "reply" && event?.type !== "posted" && event?.type !== "bot") return;
      const source = event.type === "bot" ? `bot|${event.id}|${event.at}|${JSON.stringify(event.from)}|${fingerprint(event.text)}` : eventKey(event);
      result.push({ id, source, from: part.from || null, turn, part, anchor: `${id}#${n}` });
    });
  }
  index.rows.set(id, result);
  return result;
}

const rowAt = (events: ChatEvent[], anchor: string) =>
  rowsOf(events, anchor.replace(/#\d+$/, "")).find((item) => item.anchor === anchor) ?? rowsOf(events, anchor).find((item) => item.anchor === anchor);
const rowOf = (events: ChatEvent[], ref: ReplyReference) => rowsOf(events, ref.id).find((item) => item.source === ref.source);

/** The agent's own line `id` names, such as a question in its log: no message holds it. */
const agentLine = (events: ChatEvent[], id: string) =>
  events.find((e): e is AgentChat => e.type === "agent_chat" && e.id === id && !e.from.person);

/** `answerer` names who a turn's answers are from when they don't say. */
export function sourceAt(events: ChatEvent[], anchor: string, answerer: (t: Turn) => string = (t) => t.label || "Concierge"): ReplyReference | null {
  const row = rowAt(events, anchor);
  if (row) return { id: row.id, source: row.source, from: row.from ?? answerer(row.turn), text: readPart(row.part, "quote", (text) => compactQuote(quoteText(text))) };
  const line = agentLine(events, anchor);
  return line ? { id: line.id, source: eventKey(line), from: line.from.name, text: compactQuote(quoteText(line.text)) } : null;
}

/** The quoted message as it was written, for a quote to draw as the chat draws it; null for a quote of
 *  one image, when the message isn't in `events`, or when it is too long to quote whole: cut short, an
 *  inline picture would show its encoded data, which the snapshot never holds. */
export function sourceWords(events: ChatEvent[], ref: ReplyReference): string | null {
  const row = ref.image === undefined ? rowOf(events, ref) : undefined;
  const words = row && stripMarkers(row.part.text);
  return words && words.length <= MAX_QUOTE ? words : null;
}

/** The picture a quote of one image points at, numbered as its message shows them; null when the
 *  quote isn't of an image, or the message or its image isn't in `events`. */
export function sourceImage(events: ChatEvent[], ref: ReplyReference): { src: string; alt: string } | null {
  if (ref.image === undefined) return null;
  const row = rowOf(events, ref);
  const image = row ? parseMarkdown(stripMarkers(row.part.text)).filter((b) => b.kind === "image")[ref.image - 1] : undefined;
  return image?.kind === "image" ? { src: image.src, alt: image.alt } : null;
}

/** Where `ref`'s source is shown: a drawn message's anchor, or an agent's own line, by the key
 *  `showInChat` opens the agents' log for. */
export function sourceAnchor(events: ChatEvent[], ref: ReplyReference): string | null {
  if (ref.source.startsWith(AGENT_LINE)) return agentLine(events, ref.id) ? ref.source : null;
  return rowOf(events, ref)?.anchor ?? null;
}
