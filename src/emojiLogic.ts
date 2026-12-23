// The emoji the message box offers: which match what's typed after a colon or searched for in the
// picker, and where a ":name" being typed starts.
import { codeRanges } from "./markdown";
import names from "./emojiNames.json";

/** `code` is what stands between the colons, and `called` it and its other whole names; `words` are
 *  what a search matches. */
export interface Emoji {
  char: string;
  code: string;
  called: string[];
  words: string[];
}

/** The short names and other words people know common emoji by, the short name first. These also
 *  open the picker, in this order. Unicode's own names (emojiNames.json) cover the rest. */
const COMMON: Record<string, string> = {
  "👍": "thumbsup +1 yes approve ok", "👎": "thumbsdown -1 no reject", "✅": "check done yes", "👀": "eyes looking", "❤️": "heart love", "🎉": "tada party celebrate hooray",
  "😀": "grinning happy smile", "😄": "smile happy", "😃": "smiley happy", "😊": "blush happy smile", "🙂": "slight_smile happy", "😁": "grin happy", "😂": "joy laugh lol tears", "🤣": "rofl laugh lol", "😅": "sweat_smile phew", "😉": "wink",
  "😍": "heart_eyes love", "🥰": "smiling_hearts love", "😎": "sunglasses cool", "🤩": "star_struck wow", "🥳": "partying happy celebrate birthday", "🤔": "thinking hmm", "🤨": "raised_eyebrow doubt", "😐": "neutral meh", "🙄": "eye_roll", "😬": "grimacing awkward",
  "😢": "cry sad", "😭": "sob sad cry", "😞": "disappointed sad", "😡": "rage angry mad", "😱": "scream shocked", "🤯": "mind_blown exploding", "😴": "sleeping tired zzz", "🤷": "shrug dunno", "🤦": "facepalm", "🙈": "see_no_evil monkey",
  "🙏": "pray thanks please", "👏": "clap applause bravo", "🙌": "raised_hands hooray", "👋": "wave hello hi bye", "👌": "ok_hand perfect", "🤝": "handshake deal agree", "💪": "muscle strong", "🤞": "fingers_crossed luck", "✌️": "peace v", "👉": "point_right",
  "🔥": "fire hot lit", "💯": "hundred 100", "🚀": "rocket ship launch", "✨": "sparkles new shiny", "⭐": "star", "💡": "bulb idea", "⚡": "zap fast lightning", "🎯": "dart target goal", "🏆": "trophy win", "🎂": "birthday cake",
  "❌": "cross x no wrong", "⚠️": "warning careful", "🚨": "rotating_light alert urgent", "🛑": "stop", "❓": "question", "❗": "exclamation", "🚧": "construction wip", "🐛": "bug", "🔧": "wrench fix", "🔒": "lock secure", "📌": "pushpin pin", "📎": "paperclip attach",
  "📝": "memo note write", "📅": "calendar date", "⏰": "alarm_clock time", "⏳": "hourglass waiting", "🔗": "link url", "🔍": "mag search find", "📈": "chart_up growth", "📉": "chart_down", "💰": "moneybag money", "☕": "coffee", "🍕": "pizza", "🍺": "beer",
};

const parts = (words: string) => words.split(/[\s_-]+/).filter(Boolean);

/** What an entry is called: its short name, else Unicode's, as one word. */
function emoji(entry: string): Emoji {
  const space = entry.indexOf(" ");
  const char = entry.slice(0, space), name = entry.slice(space + 1);
  const known = COMMON[char]?.split(" ") ?? [];
  const own = name.replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  return { char, code: known[0] ?? own, called: [...known, own], words: [...new Set([...known, own, ...known.flatMap(parts), ...parts(own)])] };
}

const GROUPS = Object.entries(names).map(([title, list]) => ({ title, emoji: list.map(emoji) }));
const byChar = new Map(GROUPS.flatMap((g) => g.emoji.map((e) => [e.char, e] as const)));
const COMMON_FIRST = Object.keys(COMMON).flatMap((char) => byChar.get(char) ?? []);
const ALL = [...new Set([...COMMON_FIRST, ...byChar.values()])];

/** What the picker shows before anything is searched for: the common ones, then the rest by group. */
export const EMOJI_GROUPS: { title: string; emoji: Emoji[] }[] = [
  { title: "Common", emoji: COMMON_FIRST },
  ...GROUPS.map((g) => ({ ...g, emoji: g.emoji.filter((e) => !COMMON_FIRST.includes(e)) })),
];

/** The emoji `query` finds: every word of it starts one of theirs. One called exactly that comes
 *  first, then the common ones, then one whose name starts so, then the rest. */
export function findEmoji(query: string, most = Infinity): Emoji[] {
  const q = query.trim().toLowerCase();
  // "+1" and "-1" are names whole.
  const asked = /^[+-]/.test(q) ? [q] : parts(q);
  if (!asked.length) return [];
  const whole = asked.join("_");
  const rank = (e: Emoji) => (e.words.includes(whole) && e.code === whole ? 0 : e.words.includes(whole) ? 1 : COMMON[e.char] ? 2 : e.code.startsWith(whole) ? 3 : 4);
  return ALL.filter((e) => asked.every((w) => e.words.some((x) => x.startsWith(w))))
    .map((e, i) => ({ e, i, r: rank(e) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .slice(0, most)
    .map((x) => x.e);
}

/** The emoji called exactly `code`, by any of its whole names. */
export const emojiCalled = (code: string): Emoji | undefined => ALL.find((e) => e.code === code.toLowerCase()) ?? ALL.find((e) => e.called.includes(code.toLowerCase()));

/** The ":name" the caret is at the end of, from its colon; `closed` when its second colon is
 *  typed. Null for any other colon: one inside a word, an address or a time ("https://", "10:30"),
 *  one with fewer than two characters after it (":D"), or one in code. */
export function emojiAt(text: string, caret: number): { start: number; query: string; closed: boolean } | null {
  const m = /(?:^|[\s(])(:([a-z+-][a-z0-9_+-]+)(:?))$/i.exec(text.slice(0, caret));
  if (!m) return null;
  const start = caret - m[1].length;
  // An unfinished code span: the backtick that will close it isn't typed yet.
  const line = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);
  if ((line.match(/`/g)?.length ?? 0) % 2 || codeRanges(text).some((r) => r.start <= start && start < r.end)) return null;
  return { start, query: m[2], closed: !!m[3] };
}

/** Where an arrow key goes from item `at` in groups of `sizes` items, each drawn in rows of
 *  `columns`: along the row and on to the next, or to the same place in the row above or below. */
export function stepGrid(sizes: readonly number[], columns: number, at: number, key: "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown"): number {
  const total = sizes.reduce((a, b) => a + b, 0);
  if (key === "ArrowLeft") return Math.max(0, at - 1);
  if (key === "ArrowRight") return Math.min(total - 1, at + 1);
  const rows: { from: number; length: number }[] = [];
  let from = 0;
  for (const size of sizes) {
    for (let i = 0; i < size; i += columns) rows.push({ from: from + i, length: Math.min(columns, size - i) });
    from += size;
  }
  const row = rows.findIndex((r) => at < r.from + r.length);
  const to = rows[row + (key === "ArrowUp" ? -1 : 1)];
  return to ? to.from + Math.min(at - rows[row].from, to.length - 1) : at;
}
