// Takes the words of messages their writers deleted out of this browser's copy of a thread, as
// `blank` in src-tauri/src/chat/deleted.rs does on a Mac.
import { decodeReply, encodeReply, placeOnly } from "../replyLogic";
import { editMark, goneWords, quotedName, type ChatEvent } from "../thread";

export function blankDeleted(events: Record<string, unknown> | undefined) {
  const said = Object.values(events ?? {}) as ChatEvent[];
  const gone = goneWords(said);
  if (!gone.size) return;
  for (const e of said) {
    if ((e.type === "sent" || e.type === "steered" || (e.type === "bot" && e.role === "me")) && gone.has(e.id)) {
      e.text = "";
      if (e.type !== "sent" || !e.context) continue;
      const place = placeOnly(e.context);
      if (place) e.context = place;
      else delete e.context;
    } else if ((e.type === "reply" && gone.has(`${e.id}/${e.file}`)) || (e.type === "posted" && gone.has(e.id))) {
      e.text = editMark(e.text);
    } else if (e.type === "sent" && e.context) {
      const quote = decodeReply(e.context);
      if (quote && gone.has(quotedName(quote.source))) e.context = encodeReply({ ...quote, text: "" });
    }
  }
}
