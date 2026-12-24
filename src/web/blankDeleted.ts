// Takes the words of messages their writers deleted out of this browser's copy of a thread, as
// `blank_words` in src-tauri/src/chat.rs does on a Mac.
import { decodeReply, encodeReply, placeOnly } from "../replyLogic";
import { deletedWords, type ChatEvent } from "../thread";

export function blankDeleted(events: Record<string, unknown> | undefined) {
  const said = Object.values(events ?? {}) as ChatEvent[];
  const gone = deletedWords(said);
  if (!gone.size) return;
  for (const e of said) {
    if ((e.type === "sent" || e.type === "edited" || e.type === "steered" || (e.type === "bot" && e.role === "me")) && gone.has(e.id)) {
      e.text = "";
      if (e.type !== "sent" || !e.context) continue;
      const place = placeOnly(e.context);
      if (place) e.context = place;
      else delete e.context;
    } else if (e.type === "sent" && e.context) {
      const quote = decodeReply(e.context);
      if (quote?.source.startsWith("message|") && gone.has(quote.source.slice("message|".length))) e.context = encodeReply({ ...quote, text: "" });
    }
  }
}
