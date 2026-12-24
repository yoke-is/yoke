// Which part of a sent message is its words, and what it says once they were edited, apart from the
// DOM. src-tauri/src/chat/edit.rs does the same for the thread's file; both run
// test-fixtures/message-words.json.
import { isPicture } from "./attachLogic";
import type { ChatEvent } from "./thread";

/** Where the list of files and the pictures `withAttachments` put at the end of `text` start, blank
 *  lines before them included: its length when it carries none. */
export function wordsEnd(text: string): number {
  const lines = text.split("\n");
  let n = lines.length;
  let pictures = lines.length;
  while (n > 0 && (!lines[n - 1].trim() || isPicture(lines[n - 1]))) if (isPicture(lines[--n])) pictures = n;
  let files = n;
  while (files > 0 && lines[files - 1].startsWith("- /")) files--;
  const listed = files < n && files > 0 && lines[files - 1] === "Attached:" && (files === 1 || lines[files - 2] === "");
  let start = listed ? files - 1 : pictures;
  if (start === lines.length) return text.length;
  while (start > 0 && !lines[start - 1].trim()) start--;
  return start ? lines.slice(0, start).join("\n").length : 0;
}

/** The words of a sent message, as its writer edits them. */
export const wordsOf = (text: string): string => text.slice(0, wordsEnd(text));

/** Whether a message saying `text` can be edited: not one with Yoke's own marks in it, nor one with
 *  a picture among its words, which would go with them. */
export const editableText = (text: string): boolean => !text.includes("<!-- yoke:") && !wordsOf(text).split("\n").some(isPicture);

function reworded(text: string, words: string): string {
  if (!words) return "";
  const carried = text.slice(wordsEnd(text)).trimStart();
  return carried ? `${words}\n\n${carried}` : words;
}

/** `events` with each edited message saying its newest words: the same array when nothing changes,
 *  and the same object for each event that doesn't. */
export function foldEdits(events: ChatEvent[]): ChatEvent[] {
  const words = new Map<string, string>();
  for (const e of events) if (e.type === "edited") words.set(e.id, e.text);
  if (!words.size) return events;
  let changed = false;
  const out = events.map((e) => {
    const now = e.type === "sent" && e.text ? words.get(e.id) : undefined;
    if (e.type !== "sent" || now === undefined) return e;
    const text = reworded(e.text, now);
    if (text === e.text) return e;
    changed = true;
    return { ...e, text };
  });
  return changed ? out : events;
}
