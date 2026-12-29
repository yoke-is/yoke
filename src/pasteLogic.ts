// Long pastes in a message, apart from the DOM. The composer holds a long paste as a pill;
// the message carries it whole, inside a fence tagged `pasted`, so the agent reads every
// word and the thread can show it as a pill again. An invited person's text file goes the
// same way, its name after the tag.

/** The fence tag that marks a block of the message as pasted. */
export const PASTED = "pasted";

/** A paste this long becomes a pill instead of filling the box. */
export const PILL_LINES = 15;
export const PILL_CHARS = 1200;

export function isLongPaste(text: string): boolean {
  const t = text.trim();
  return t.length >= PILL_CHARS || t.split("\n").length >= PILL_LINES;
}

/** `text` in a `pasted` fence longer than any backtick run that starts one of its lines, so no
 *  line inside can close it early. `name`: the file it came from. */
export function fencePasted(text: string, name = ""): string {
  const longest = Math.max(2, ...[...text.matchAll(/^\s*(`+)/gm)].map((m) => m[1].length));
  const fence = "`".repeat(longest + 1);
  // On the fence's own line, which a line break would end and a backtick would make no fence elsewhere.
  const from = name.replace(/[\s`\p{Cc}\u2028\u2029]+/gu, " ").trim();
  return `${fence}${PASTED}${from && ` ${from}`}\n${text.replace(/\n+$/, "")}\n${fence}`;
}

/** The message as sent: the person's words (if any), then each paste in its own fence. */
export function withPastes(text: string, pastes: string[]): string {
  if (!pastes.length) return text;
  return [text.trimEnd(), ...pastes.map((paste) => fencePasted(paste))].filter(Boolean).join("\n\n");
}

export interface PasteSummary {
  /** The first line with words on it, shortened. */
  start: string;
  lines: number;
}

const START_CHARS = 48;

export function summarize(text: string): PasteSummary {
  const t = text.trim();
  const first = t.split("\n").find((l) => l.trim())?.trim().replace(/\s+/g, " ") ?? "";
  const start = first.length > START_CHARS ? `${first.slice(0, START_CHARS).trimEnd()}…` : first;
  return { start, lines: t ? t.split("\n").length : 0 };
}

/** "1 line", "42 lines". */
export function lineCount(n: number): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? "line" : "lines"}`;
}
