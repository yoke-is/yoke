import { readOnce } from "./readOnce";
import type { ChatEvent } from "./thread";

/** Where a host message Yoke brought in from iMessage came from, as its mark says
 *  (`imessage_text` in src-tauri/src/chat.rs): when Plow says it was sent, in milliseconds, or null
 *  when the mark doesn't say. Null for any other message. */
export function imessageOrigin(text: string): { sent: number | null } | null {
  // The mark's JSON is one line; what it tells the lead follows it.
  const m = /<!--\s*yoke:imessage\s+(\{.*?\})[^\n]*?-->/.exec(text);
  if (!m) return null;
  try {
    const o = JSON.parse(m[1]) as { sent?: unknown };
    const at = typeof o.sent === "string" ? Date.parse(o.sent) : NaN;
    return { sent: Number.isFinite(at) ? at : null };
  } catch {
    return { sent: null };
  }
}

/** Whether the host's message `text` quotes one of their iMessages or an answer to it, as Yoke marks
 *  it (`IMESSAGE_QUOTED` in src-tauri/src/chat.rs). */
export const quotesImessage = (text: string): boolean => text.startsWith("<!-- yoke:imessage quoted ");

/** The ids of the lines in `events` that only the host sees: their iMessages, their messages that
 *  quote one, and the agents' and Yoke's lines about either. An answer has its message's id. */
export function hostOnlyIds(events: readonly ChatEvent[]): Set<string> {
  let ids = known.get(events);
  if (!ids) known.set(events, (ids = readHostOnly(events)));
  return ids;
}
// Each update replaces the event array, so its rows share one reading of it.
const known = new WeakMap<readonly ChatEvent[], Set<string>>();
function readHostOnly(events: readonly ChatEvent[]): Set<string> {
  const ids = new Set(events.flatMap((e) => (e.type === "sent" && ((e.author?.role ?? "host") === "host" ? readOnce(e, e.text, "imessage", (t) => t.includes("<!-- yoke:imessage ")) : e.author?.role === "notice" && e.text.startsWith("<!-- yoke:imessage undelivered -->")) ? [e.id] : [])));
  if (ids.size) for (const e of events) if (ids.has(lineAbout(e) ?? "")) ids.add(e.id);
  return ids;
}

/** The id of the message that `e`, a line with an id of its own, is about: an agent's or Yoke's line
 *  about one, or Yoke's note that one may not have arrived or couldn't be sent, or that what it asked for shipped (`about_message` in src-tauri/src/chat.rs). */
export const lineAbout = (e: ChatEvent): string | undefined =>
  e.type === "agent_chat" ? e.reply_to : e.type === "posted" ? /^(?:send-(?:unconfirmed|refused)-(.+)|shipped-([0-9A-Za-z]+)-.+)\.md$/.exec(e.file)?.slice(1).find(Boolean) : undefined;

/** How many words in a row, the same as in a line only the host sees, make some words a copy of it. */
const COPIED_WORDS = 5;
/** A shorter line counts when all of it is there, if it has this many words. */
const SHORT_LINE_WORDS = 3;
/** Without punctuation. Scripts that don't space words apart count each character. */
const wordsOf = (text: string): string[] =>
  text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]|[\p{L}\p{N}]+/gu) ?? [];
/** The words of `text` in lower case, as written and in one form: no unseen characters, a Turkish İ or ı as
 *  a plain i, and each accent joined to its letter. As written too, since in Persian or Khmer an unseen
 *  character can be what parts two words. */
function readingsOf(text: string): string[][] {
  const written = text.toLowerCase();
  const one = written.replace(/\p{Default_Ignorable_Code_Point}+/gu, "").replace(/i\u0307|ı/g, "i").normalize();
  return (one === written ? [written] : [written, one]).map(wordsOf);
}
const runsOf = (words: string[], length: number): string[] => words.slice(length - 1).map((_, i) => words.slice(i, i + length).join(" "));

/** What copies the lines in `events` that only the host sees: each run of `COPIED_WORDS` words in one, or all
 *  of a shorter one. Yoke's own notes don't count: their words are about any message, and what they quote is in
 *  the message itself. */
export function hostOnlyRuns(events: readonly ChatEvent[]): Set<string> {
  let runs = copied.get(events);
  if (!runs) {
    const ids = hostOnlyIds(events);
    copied.set(events, (runs = new Set(ids.size ? events.flatMap((e) => {
      if (!(e.type === "sent" || e.type === "reply" || (e.type === "agent_chat" && e.from.name !== "Yoke")) || !ids.has(e.id)) return [];
      return readOnce(e, e.text, "copied", (text) => {
        return readingsOf(withoutImessageMark(text).replace(/<!--[\s\S]*?-->/g, "")).flatMap((line) => (line.length < SHORT_LINE_WORDS ? [] : runsOf(line, Math.min(line.length, COPIED_WORDS))));
      });
    }) : [])));
  }
  return runs;
}
const copied = new WeakMap<readonly ChatEvent[], Set<string>>();

/** Some words in the order they are read, and whether they are `blank` already. */
export interface Said { text: string; blank?: boolean }

/** Whether `said` has one of `runs` in it that isn't all blank. */
export function hasRun(runs: ReadonlySet<string>, said: readonly Said[]): boolean {
  if (!runs.size) return false;
  const read = said.map(({ text, blank }) => ({ readings: readingsOf(text), blank }));
  return [0, 1].some((form) => {
    const words = read.flatMap(({ readings, blank }) => (readings[form] ?? readings[0]!).map((word) => ({ word, blank })));
    return words.some((_, i) => {
      for (let length = SHORT_LINE_WORDS; length <= COPIED_WORDS && i + length <= words.length; length++) {
        const run = words.slice(i, i + length);
        if (run.some((w) => !w.blank) && runs.has(run.map((w) => w.word).join(" "))) return true;
      }
      return false;
    });
  });
}

/** Whether `said` repeats words of a line in `events` that only the host sees, or of an answer to
 *  one, wherever in the window it was read. */
export const repeatsHostOnly = (events: readonly ChatEvent[], said: string): boolean => hasRun(hostOnlyRuns(events), [{ text: said }]);

/** On a row or card that only the host sees: words selected there make no new message,
 *  since they would go without what says they're private. */
export const HOST_ONLY = "data-host-only";

/** `HOST_ONLY` for the row that draws line `key` (an id, or an id and "#" with its reply's place). */
export const hostOnlyMark = (events: readonly ChatEvent[] | undefined, key: string): Record<string, string> =>
  hostOnlyIds(events ?? []).has(key.split("#")[0]!) ? { [HOST_ONLY]: "" } : {};

/** `HOST_ONLY` for the host's message `m` on its way: naming one of the lines only the host sees
 *  makes it one too, once the thread has it. */
export function sendingHostOnly(events: readonly ChatEvent[] | undefined, m: { text: string; context?: string } | undefined): Record<string, string> {
  const said = m ? `${m.text}\n${m.context ?? ""}` : "";
  return [...hostOnlyIds(events ?? [])].some((id) => said.includes(id)) ? { [HOST_ONLY]: "" } : {};
}

/** `text` without its iMessage mark: the words the host wrote. */
export function withoutImessageMark(text: string): string {
  return text.replace(/<!--\s*yoke:imessage\s+[\s\S]*?-->\n?/, "");
}
