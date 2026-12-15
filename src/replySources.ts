// Match the folded thread's display anchors back to durable source events.
import { authorName, turns, type ChatEvent, type ReplyPart } from "./thread";
import { quoteText, compactQuote, type ReplyReference } from "./replyLogic";

type Row = ReplyReference & { anchor: string };
const same = (event: ChatEvent, part: ReplyPart): boolean => {
  if (!("text" in event) || event.at !== part.at || event.text !== part.text) return false;
  if (event.type === "reply") return event.is_final === part.isFinal && !part.from;
  if (event.type === "posted") return part.isFinal && !part.from;
  return event.type === "bot" && event.role === "bot" && event.from === part.from;
};

const cached = new WeakMap<ChatEvent[], Row[]>();
const fingerprint = (text: string): string => {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return `${text.length}:${hash >>> 0}`;
};
/** Thread updates replace the event array; share its folded source index across rendered quotes. */
function rows(events: ChatEvent[]): Row[] {
  const found = cached.get(events);
  if (found) return found;
  const byId = new Map<string, { event: ChatEvent; index: number }[]>();
  const seen = new Set<string>();
  events.forEach((event, index) => {
    if (event.type === "reply") {
      const key = `${event.id}/${event.file}`;
      if (seen.has(key)) return;
      seen.add(key);
    }
    const bucket = byId.get(event.id) ?? [];
    bucket.push({ event, index });
    byId.set(event.id, bucket);
  });
  const result: Row[] = [];
  for (const turn of turns(events)) {
    if (!turn.posted) result.push({ id: turn.id, source: `message|${turn.id}`, from: authorName(turn.author), text: turn.text, anchor: turn.id });
    const candidates = [...(byId.get(turn.id) ?? [])];
    turn.replies.forEach((part, n) => {
      if (part.note) return;
      const at = candidates.findIndex(({ event }) => same(event, part));
      if (at < 0) return;
      const { event } = candidates.splice(at, 1)[0];
      const source = event.type === "reply" ? `reply|${event.id}|${event.file}` : event.type === "posted" ? `posted|${event.id}` : `bot|${event.id}|${event.at}|${JSON.stringify("from" in event ? event.from : "")}|${fingerprint(part.text)}`;
      result.push({ id: turn.id, source, from: part.from || turn.label || "Concierge", text: part.text, anchor: `${turn.id}#${n}` });
    });
  }
  cached.set(events, result);
  return result;
}

export function sourceAt(events: ChatEvent[], anchor: string): ReplyReference | null {
  const row = rows(events).find((item) => item.anchor === anchor);
  return row ? { id: row.id, source: row.source, from: row.from, text: compactQuote(quoteText(row.text)) } : null;
}

export function sourceAnchor(events: ChatEvent[], ref: ReplyReference): string | null {
  return rows(events).find((item) => item.id === ref.id && item.source === ref.source)?.anchor ?? null;
}
