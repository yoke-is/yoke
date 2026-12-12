// Pure logic for a card's "Mentioned in chat" list: which messages in a project's thread
// name a bead, and a one-line look at each.

import { beadIdsIn } from "./boardLogic";
import { withoutTicket } from "./help";
import { authorName, isMine, isRoomConversation, type Author, type Turn } from "./thread";

export interface Mention {
  /** The message's `data-msg` in the chat: the turn's id for its sent text, `id#i` for its i-th reply. */
  key: string;
  at: number;
  who: string;
  text: string;
}

/** The thread's messages that name `id` (whole ids only), newest first. */
export function mentionsOf(thread: Turn[], id: string, viewer: Author, concierge = "Concierge"): Mention[] {
  const out: Mention[] = [];
  const names = (text: string) => beadIdsIn(text, [id]).length > 0;
  for (const t of thread) {
    if (!t.posted && names(t.text)) {
      out.push({ key: t.id, at: t.at, who: isMine(t, viewer) ? "You" : authorName(t.author), text: snippet(t.text, id) });
    }
    t.replies.forEach((r, i) => {
      // A status line, or an answer marked as room conversation, never shows in the chat.
      if (r.note || isRoomConversation(r.text)) return;
      const text = withoutTicket(r.text);
      if (names(text)) out.push({ key: `${t.id}#${i}`, at: r.at, who: r.from || (t.posted ? concierge : t.label), text: snippet(text, id) });
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Max characters on either side of the id in a snippet. */
const BEFORE = 36;
const AFTER = 60;

/** One line of `text` around the first `id`, Markdown marks dropped, cut with an ellipsis. */
export function snippet(text: string, id: string): string {
  const flat = text
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/[*`#>]+/g, "")
    .replace(/^\s*[-+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  // The whole id, not the front of a longer one (yoke-7k2 inside yoke-7k2.4).
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const at = Math.max(0, flat.search(new RegExp(`(?<![\\w.-])${esc}(?![\\w-]|\\.\\d)`)));
  let start = Math.max(0, at - BEFORE);
  let end = Math.min(flat.length, at + id.length + AFTER);
  // Whole words at the cut ends, never past the id.
  if (start > 0) start = Math.min(at, flat.indexOf(" ", start) + 1 || start);
  if (end < flat.length) end = flat.lastIndexOf(" ", end) > at + id.length ? flat.lastIndexOf(" ", end) : end;
  return `${start > 0 ? "…" : ""}${flat.slice(start, end).trim()}${end < flat.length ? "…" : ""}`;
}
