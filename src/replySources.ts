// Match the folded thread's display anchors back to durable source events.
import { eventKey, authorName, readPart, stripMarkers, talkIn, turns, type ChatEvent, type ReplyPart, type Turn } from "./thread";
import { parseMarkdown } from "./markdown";
import { quoteText, compactQuote, MAX_QUOTE, type ReplyReference } from "./replyLogic";

type Row = Omit<ReplyReference, "text"> & { anchor: string; part: Turn | ReplyPart; event?: ChatEvent };
const same = (event: ChatEvent, part: ReplyPart): boolean => {
  if (!("text" in event) || event.at !== part.at || event.text !== part.text) return false;
  if (event.type === "reply") return event.is_final === part.isFinal && !part.from;
  if (event.type === "posted") return part.isFinal && !part.from;
  return event.type === "bot" && event.role === "bot" && event.from === part.from;
};

const fingerprint = (text: string): string => {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return `${text.length}:${hash >>> 0}`;
};
/** What a thread holds under each message id: its events, and its turns once folded. */
interface Index { events: Map<string, ChatEvent[]>; turns: Map<string, Turn[]>; rows: Map<string, Row[]> }
const cached = new WeakMap<ChatEvent[], Index>();
/** Thread updates replace the event array; share its index across rendered quotes. */
function indexOf(events: ChatEvent[]): Index {
  const found = cached.get(events);
  if (found) return found;
  const by = <T extends { id: string }>(items: readonly T[]) => {
    const map = new Map<string, T[]>();
    for (const item of items) {
      const bucket = map.get(item.id);
      if (bucket) bucket.push(item);
      else map.set(item.id, [item]);
    }
    return map;
  };
  const index = { events: by(talkIn(events).talk), turns: by(turns(events)), rows: new Map<string, Row[]>() };
  cached.set(events, index);
  return index;
}

/** The sources of the turns `id` names. A drawn message asks for its own several times a draw, so
 *  a long thread's other messages are never looked at. */
function rowsOf(events: ChatEvent[], id: string): Row[] {
  const index = indexOf(events);
  const found = index.rows.get(id);
  if (found) return found;
  const files = new Set<string>();
  const own = (index.events.get(id) ?? []).filter((event) => event.type !== "reply" || (!files.has(event.file) && files.add(event.file)));
  const result: Row[] = [];
  for (const turn of index.turns.get(id) ?? []) {
    if (!turn.posted) result.push({ id, source: `message|${id}`, from: authorName(turn.author), part: turn, anchor: id, event: own.find((e) => e.type === "sent" || (e.type === "bot" && e.role === "me")) });
    const candidates = [...own];
    turn.replies.forEach((part, n) => {
      if (part.note) return;
      const at = candidates.findIndex((event) => same(event, part));
      if (at < 0) return;
      const [event] = candidates.splice(at, 1);
      const source = event.type === "reply" ? `reply|${event.id}|${event.file}` : event.type === "posted" ? `posted|${event.id}` : `bot|${event.id}|${event.at}|${JSON.stringify("from" in event ? event.from : "")}|${fingerprint(part.text)}`;
      result.push({ id, source, from: part.from || turn.label || "Concierge", part, anchor: `${id}#${n}`, event });
    });
  }
  index.rows.set(id, result);
  return result;
}

const rowAt = (events: ChatEvent[], anchor: string) =>
  rowsOf(events, anchor.replace(/#\d+$/, "")).find((item) => item.anchor === anchor) ?? rowsOf(events, anchor).find((item) => item.anchor === anchor);
const rowOf = (events: ChatEvent[], ref: ReplyReference) => rowsOf(events, ref.id).find((item) => item.source === ref.source);

export function sourceAt(events: ChatEvent[], anchor: string): ReplyReference | null {
  const row = rowAt(events, anchor);
  return row ? { id: row.id, source: row.source, from: row.from, text: readPart(row.part, "quote", (text) => compactQuote(quoteText(text))) } : null;
}

/** Resolve an event from this thread through the same rows as a drawn chat quote. */
export function sourceOf(events: ChatEvent[], event: ChatEvent): ReplyReference | null {
  const row = rowsOf(events, event.id).find((row) => row.event && eventKey(row.event) === eventKey(event)
    && "text" in row.event && "text" in event && row.event.text === event.text
    && (event.type !== "bot" || (row.event.type === "bot" && row.event.from === event.from)));
  return row ? sourceAt(events, row.anchor) : null;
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

export function sourceAnchor(events: ChatEvent[], ref: ReplyReference): string | null {
  return rowOf(events, ref)?.anchor ?? null;
}
