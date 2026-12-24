// Takes the words of messages their writers deleted out of this browser's copy of a thread, as
// `blank` in src-tauri/src/chat/deleted.rs does on a Mac.
import { decodeReply, encodeReply, placeOnly } from "../replyLogic";
import { deletedAnswer, deletedWords, editMark, postedEdit, type ChatEvent } from "../thread";

export function blankDeleted(events: Record<string, unknown> | undefined) {
  const said = Object.values(events ?? {}) as ChatEvent[];
  const deleted = deletedWords(said);
  if (!deleted.size) return;
  // With the answers and posts whose words go, a reviewer's edits of deleted ones included.
  const gone = new Set(deleted);
  for (const e of said) {
    if (deletedAnswer(e, gone)) gone.add(`${(e as { id: string }).id}/${(e as { file: string }).file}`);
    else if (e.type === "posted" && gone.has(postedEdit(e, e.text)?.of ?? "")) gone.add(e.id);
  }
  /** What a quote's source names, as `gone` does. */
  const named = (source: string) => {
    const [kind, id, ...file] = source.split("|");
    return kind === "message" || kind === "posted" ? [id, ...file].join("|") : kind === "reply" ? `${id}/${file.join("|")}` : "";
  };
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
      if (quote && gone.has(named(quote.source))) e.context = encodeReply({ ...quote, text: "" });
    }
  }
}
