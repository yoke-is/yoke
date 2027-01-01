// What the message box's format buttons and keys do to a draft, apart from the DOM. The draft is
// Markdown text, and formatSpans (../markdown) says what of it the sent message will format, so a
// button reads as on, and takes a format off, exactly where the message would show it.
import { formatSpans, longestTicks, type FormatSpan } from "../markdown";
import { authoredMentions } from "../thread";

export type Format = "strong" | "em" | "del" | "ol" | "ul" | "code" | "fence";
type InlineFormat = "strong" | "em" | "del" | "code";

/** Put `insert` in place of characters `start` to `end`, then select `from` to `to`. One that
 *  changes no words only moves the caret. */
export type DraftEdit = { start: number; end: number; insert: string; from: number; to: number };

/** Markers to try in turn: beside a `*` of the words' own, one kind can read as part of it. */
const MARKERS: Record<Exclude<InlineFormat, "code">, string[]> = { strong: ["**", "__"], em: ["*", "_"], del: ["~~"] };
const isInline = (f: string): f is InlineFormat => f === "strong" || f === "em" || f === "del" || f === "code";

/** A quote's `>` markers and the indent at a line's start. */
const LEAD = /^(?: {0,3}> ?)*\s*/;
/** What starts a list item or a heading. */
const ITEM = /^(?:[-*+]|\d{1,9}[.)])\s+/;
const BLOCK_START = /^(?:(?:[-*+]|\d{1,9}[.)]|#{1,6})\s+)/;

/** An @mention that starts the words. It names someone only after a space or a line's start, so a
 *  marker right before it would send the message to someone else. */
const NAMED = /^@[\p{L}\p{N}_]\S*\s*/u;
/** Whether the `_` at `at` runs on from an @mention, whose name would take it in. */
function joinsName(text: string, at: number): boolean {
  if (text[at] !== "_") return false;
  let from = at;
  while (from && !/\s/.test(text[from - 1])) from--;
  return text[from] === "@" && from + 1 < at;
}

type Line = { start: number; end: number };
/** The @-word that a marker put at `at` would cut, changing who the draft mentions. */
function cutName(text: string, at: number): Line | null {
  if (at === text.length || /\s/.test(text[at])) return null;
  let [start, end] = [at, at];
  while (start && !/\s/.test(text[start - 1])) start--;
  if (!text.slice(start, at).includes("@")) return null;
  while (end < text.length && !/\s/.test(text[end])) end++;
  return authoredMentions(`${text.slice(0, at)}**${text.slice(at)}`).join() === authoredMentions(text).join() ? null : { start, end };
}

/** The lines `start` to `end` touches. */
function linesAt(text: string, start: number, end: number): Line[] {
  const out: Line[] = [];
  // A search from -1 looks at the first character too, which may be the line break after an empty line.
  let at = start ? text.lastIndexOf("\n", start - 1) + 1 : 0;
  for (;;) {
    const stop = text.indexOf("\n", at);
    const line = { start: at, end: stop === -1 ? text.length : stop };
    // A selection that ends at a line's very start doesn't take that line in.
    if (!out.length || line.start < end) out.push(line);
    if (stop === -1 || stop >= end) return out;
    at = stop + 1;
  }
}

type Change = { at: number; remove: number; insert: string };
/** Changes to a draft, none overlapping, as one edit that keeps `sel` on the words it was on. */
function asEdit(text: string, changes: Change[], sel: Line): DraftEdit | null {
  if (!changes.length) return null;
  const sorted = [...changes].sort((a, b) => a.at - b.at);
  const start = sorted[0].at;
  let end = start;
  let insert = "";
  for (const c of sorted) {
    insert += text.slice(end, c.at) + c.insert;
    end = c.at + c.remove;
  }
  /** Where `pos` goes; `after`: past what is put in right at it. */
  const moved = (pos: number, after: boolean) => {
    let by = 0;
    for (const c of sorted) {
      if (c.at > pos || (c.at === pos && !after && !c.remove)) break;
      by += (c.at === pos && !after ? 0 : c.insert.length) - Math.min(c.remove, pos - c.at);
    }
    return pos + by;
  };
  const from = moved(sel.start, true);
  return { start, end, insert, from, to: sel.start === sel.end ? from : Math.max(from, moved(sel.end, false)) };
}

const covers = (s: Line, p: Line) => s.start <= p.start && p.end <= s.end;
/** The words of `s`, without its markers. */
const inside = (s: FormatSpan): Line => ({ start: s.start + s.open, end: s.end - s.close });

/** Code whose words hold a backtick keeps a space at each end, which goes with its markers. */
function takeOff(text: string, s: FormatSpan): Change[] {
  const { start, end } = inside(s);
  const pad = s.kind === "code" && s.open > 1 && end - start > 2 && text[start] === " " && text[end - 1] === " " ? 1 : 0;
  return [{ at: s.start, remove: s.open + pad, insert: "" }, { at: end - pad, remove: s.close + pad, insert: "" }];
}

/** Whether line `l` is one of a code block's or a table's, whose words and shape stay as written. */
const setApart = (spans: readonly FormatSpan[], l: Line) => spans.some((s) => (s.kind === "fence" || s.kind === "table") && s.start < l.end && l.start <= s.end);

/** The parts of the selection an inline format goes on: on each line, the words without the line's
 *  bullet, number or `#`, the @mentions they start with (code takes those in as words), the spaces
 *  around them, or half of a format they cut through. */
function pieces(text: string, start: number, end: number, spans: readonly FormatSpan[], f: InlineFormat): Line[] {
  const out: Line[] = [];
  const lines = linesAt(text, start, end);
  for (const line of lines) {
    // One cell of a table can take a format; a selection that runs past a row leaves tables out.
    if (setApart(lines.length > 1 ? spans : spans.filter((s) => s.kind === "fence"), line)) continue;
    const words = text.slice(line.start, line.end);
    const lead = LEAD.exec(words)![0].length;
    const first = line.start + lead + (BLOCK_START.exec(words.slice(lead))?.[0].length ?? 0);
    const p = { start: Math.max(start, first), end: Math.min(end, line.end) };
    while (p.start < p.end && /\s/.test(text[p.start])) p.start++;
    // A selection in the format already takes it off, whatever it cuts.
    if (p.start < p.end && !spans.some((s) => s.kind === f && covers(s, p))) {
      p.start = cutName(text, p.start)?.end ?? p.start;
      p.end = cutName(text, p.end)?.start ?? p.end;
      while (p.start < p.end && /\s/.test(text[p.start])) p.start++;
    }
    if (f !== "code" && (p.start === line.start || /\s/.test(text[p.start - 1]))) {
      for (let m; (m = NAMED.exec(text.slice(p.start, line.end))); ) p.start += m[0].length;
    }
    while (p.end > p.start && /\s/.test(text[p.end - 1])) p.end--;
    if (p.start >= p.end) continue;
    for (let grew = true; grew; ) {
      grew = false;
      for (const s of spans) {
        if (!isInline(s.kind) || s.end <= p.start || p.end <= s.start || covers(s, p) && covers(inside(s), p)) continue;
        if (s.start < p.start || p.end < s.end) {
          p.start = Math.min(p.start, s.start);
          p.end = Math.max(p.end, s.end);
          grew = true;
        }
      }
    }
    const last = out[out.length - 1];
    if (last && p.start <= last.end) last.end = Math.max(last.end, p.end);
    else out.push(p);
  }
  return out;
}

/** What the draft would say of a word typed at the caret, read with an `x` there: every format that
 *  would hold it, and of those the ones that hold nothing else, so are empty now (`pairs`). Offsets
 *  are in the draft with the `x`. `held` are the inline formats that hold it and other words too,
 *  outermost first, as they are in the draft. */
function atCaret(text: string, at: number): { spans: readonly FormatSpan[]; pairs: FormatSpan[]; held: FormatSpan[] } {
  const typed = `${text.slice(0, at)}x${text.slice(at)}`;
  const spans = formatSpans(typed);
  const pairs: FormatSpan[] = [];
  let typing: Line = { start: at, end: at + 1 };
  for (let s: FormatSpan | undefined; (s = spans.find((o) => isInline(o.kind) && covers(inside(o), typing) && covers(typing, inside(o)))); typing = s) pairs.push(s);
  // Without an empty pair the rest reads as well as before; without a real marker's own characters
  // (a caret between the last two stars of bold words) the others would be left showing.
  const empty = [...pairs];
  if (pairs.length && showing(`${typed.slice(0, typing.start)}x${typed.slice(typing.end)}`) > showing(text)) pairs.length = 0;
  const on = spans.filter((s) => s.start <= at && at < s.end - s.close);
  const held = on.filter((s) => isInline(s.kind) && !empty.includes(s)).map((s) => ({ ...s, end: s.end - 1 }));
  return { spans: on, pairs, held: held.sort((a, b) => a.start - b.start || b.end - a.end) };
}

/** How many of `text`'s marks format nothing, so the message would show them. */
function showing(text: string): number {
  const marker = markersIn(text, formatSpans(text));
  let n = 0;
  for (let i = 0; i < text.length; i++) if (!marker[i] && "*_~`".includes(text[i])) n++;
  return n;
}

/** A space typed first in an empty pair a button made goes in front of it: a marker beside a space
 *  formats nothing. Null for a plain space. */
export function spaceAt(text: string, start: number, end: number, ends: Ends): Followed | null {
  if (start !== end || !ends.includes(start) || !"*_~".includes(text[start - 1])) return null;
  const { pairs } = atCaret(text, start);
  const pair = pairs[pairs.length - 1];
  if (!pair) return null;
  const insert = ` ${text.slice(pair.start, pair.end - 1)}`;
  const edit = { start: pair.start, end: pair.end - 1, insert, from: start + 1, to: start + 1 };
  return { edit, ends: ends.map((at) => (at > pair.start ? at + 1 : at)) };
}

/** Where the formats a person turned on end: the offsets of their closing markers. */
export type Ends = readonly number[];

/** How much of `was` is still as it was at the start and the end of `now`. The `caret` typing left
 *  says which of several like characters changed. */
function unchanged(was: string, now: string, caret?: number): { same: number; after: number } {
  const short = Math.min(was.length, now.length);
  if (caret !== undefined && was.endsWith(now.slice(caret))) {
    const after = now.length - caret;
    const same = short - after;
    if (same >= 0 && was.slice(0, same) === now.slice(0, same)) return { same, after };
  }
  let same = 0;
  while (same < short && was[same] === now[same]) same++;
  let after = 0;
  while (after < short - same && was[was.length - 1 - after] === now[now.length - 1 - after]) after++;
  return { same, after };
}

/** `ends` once the draft `was` reads `now`: one beside the change goes with the words after it. */
export function followEnds(ends: Ends, was: string, now: string, caret?: number): Ends {
  if (!ends.length || was === now) return ends;
  const { same, after } = unchanged(was, now, caret);
  return ends.flatMap((at) => (at >= was.length - after ? [at + now.length - was.length] : at <= same ? [at] : []));
}

/** Whether a mark is at `at`: a format ends at no other place. */
const marked = (text: string, at: number) => "*_~`".includes(text[at] ?? " ");

/** `ends` once a button or key made `edit`, which leaves the draft reading `now`. `inline`: it can
 *  have turned on a format that ends at the caret, as a list, a code block or a new line can't. */
export function endsAfter(ends: Ends, edit: DraftEdit, now: string, inline: boolean): Ends {
  const by = edit.insert.length - (edit.end - edit.start);
  const kept = ends.flatMap((at) => (at >= edit.end ? [at + by] : at < edit.start ? [at] : []));
  return inline && marked(now, edit.to) ? [...new Set([...kept, edit.to])] : kept;
}

/** A change to the draft, and where its formats end after it. */
export type Followed = { edit: DraftEdit; ends: Ends };

/** The format of `text` whose closing mark begins at `at`: which of the stars in `***` close the bold
 *  is for the whole draft to say. */
function closingAt(text: string, at: number): FormatSpan | undefined {
  const { pairs, held } = atCaret(text, at);
  return [...pairs.map((p) => ({ ...p, end: p.end - 1 })), ...held].find((s) => s.end - s.close === at);
}

/** `ends` as the draft reads: each where its format's closing mark begins, with that format. A `sure`
 *  one has neither a space nor an empty pair before it, so there is nothing to tidy at it. */
function settled(ends: Ends, text: string): { at: number; span?: FormatSpan; sure: boolean }[] {
  const out: { at: number; span?: FormatSpan; sure: boolean }[] = [];
  // After a letter, and in the marks right after such an end, the draft as it stands says which format
  // ends there: one read for all of them.
  const plain = new Map<number, FormatSpan>();
  if (ends.length) for (const s of formatSpans(text)) if (isInline(s.kind)) plain.set(s.end - s.close, s);
  let past = -1;
  for (const at of [...new Set(ends)].sort((a, b) => a - b)) {
    // Inside the mark before it: no end of its own.
    if (at < past) continue;
    const read = /[^\s*_~`]/.test(text[at - 1] ?? "") || (at === past && out[out.length - 1].sure) ? plain.get(at) : undefined;
    const span = read ?? closingAt(text, at);
    out.push({ at, span, sure: !!read });
    if (span) past = span.end;
  }
  return out;
}

/** `ends` with those of the empty formats around the caret, one inside the other, where the draft has
 *  them: turning one on inside another can put it outside (`***` opens the bold first). */
function nested(ends: Ends, text: string, caret: number): Ends {
  const { pairs } = atCaret(text, caret);
  const outer = pairs[pairs.length - 1];
  const inside = (at: number) => !!outer && at >= caret && at < outer.end - 1;
  if (ends.filter(inside).length !== pairs.length) return ends;
  return [...ends.filter((at) => !inside(at)), ...pairs.map((p) => p.end - 1 - p.close)];
}

/** Where the formats of `was` that end at `ends` do in `now`, when only their closing marks moved. */
function movedEnds(ends: Ends, was: string, now: string): Ends {
  const spans = formatSpans(now);
  return settled(ends, was).flatMap(({ span: s }) => {
    const t = s && spans.find((x) => x.kind === s.kind && x.start === s.start);
    return t ? [t.end - t.close] : [];
  });
}

/** What goes with words a person deleted or typed over, which left the draft `was`, with formats that
 *  end at `ends`, reading `now`: the rest of the marks of each format that lost some of one. */
export function unpaired(ends: Ends, was: string, now: string, caret: number): Followed | null {
  const { same, after } = unchanged(was, now, caret);
  const cut = { start: same, end: was.length - after };
  if (cut.start >= cut.end) return null;
  const by = now.length - was.length;
  const gone: Line[] = [];
  const on = settled(ends, was);
  for (const { span: s } of on) {
    if (!s) continue;
    const marks = [{ start: s.start, end: s.start + s.open }, { start: s.end - s.close, end: s.end }];
    if (!marks.some((m) => m.start < cut.end && cut.start < m.end)) continue;
    for (const m of marks) {
      if (m.start < cut.start) gone.push({ start: m.start, end: Math.min(m.end, cut.start) });
      if (m.end > cut.end) gone.push({ start: Math.max(m.start, cut.end) + by, end: m.end + by });
    }
  }
  const edit = asEdit(now, gone.map((g) => ({ at: g.start, remove: g.end - g.start, insert: "" })), { start: caret, end: caret });
  if (!edit) return null;
  const left = followEnds(on.map((e) => e.at), was, now, caret).filter((at) => !gone.some((g) => g.start <= at && at < g.end));
  return { edit, ends: left.map((at) => at - gone.reduce((n, g) => n + (g.end <= at ? g.end - g.start : 0), 0)) };
}

/** The draft to send: `tidied`, and without an empty item on its last line, whose marker would show as
 *  words once the space after it is trimmed. A number alone can be words ("2024. "), so it goes only
 *  where it carries on the list above. Words on a code block's fences go below or above it, where that
 *  mentions no one new and leaves `goesTo` as it was. */
export function toSend(text: string, ends: Ends, goesTo: (draft: string) => string = () => ""): string {
  const now = offFences(tidied(text, ends), goesTo);
  const last = now.lastIndexOf("\n");
  const next = last < 0 ? "" : nextMarker(now.slice(now.lastIndexOf("\n", last - 1) + 1, last));
  const line = now.slice(last + 1);
  const bullet = now.slice(0, Math.max(last, 0)).trim() !== "" && /^[-*+]\s+$/.test(line.slice(LEAD.exec(line)![0].length));
  return bullet || (next && line === next) ? now.slice(0, last) : now;
}

/** The words after the closing fence of `block` moved to the next line: the chat draws none there. */
function fenceBreak(text: string, block: FormatSpan): DraftEdit | null {
  if (block.kind !== "fence" || !block.close) return null;
  const start = text.lastIndexOf("\n", block.end - 1) + 1;
  const { quote, after } = fenceTail(text.slice(start, block.end));
  if (!/[^\s`~]/.test(after)) return null;
  const end = block.end - after.length;
  const from = start + text.slice(start, end).trimEnd().length;
  return { start: from, end, insert: `\n${quote}`, from: block.end, to: block.end };
}

/** Whether `text` ends on a code block's closing line, where the chat draws no words. */
export function endsInFence(text: string): boolean {
  return formatSpans(text).some((s) => s.kind === "fence" && s.close > 0 && s.end === text.length);
}

/** A line that holds a code block's fence: its quote and indent, the fence, and what comes after. */
const FENCED = /^((?: {0,3}>(?: |$))*\s*)(`{3,}|~{3,})([^]*)$/;

/** Whether what comes after an opening fence is no more than a language. */
const isTag = (after: string) => /^\s*[!-~]*\s*$/.test(after) && !/[@,:;!?*`[]/.test(after);

/** Whether what comes after an opening fence starts with letters no language has, as an input method
 *  puts them in. */
const isForeign = (after: string) => /^\s*[!-~]*[^\0-\x7f]/.test(after) && !/[={]/.test(after);

/** What putting `words` in at `at`, on a fence of a closed code block, makes of that line: the fence
 *  stays whole and the words get a line of their own, for the chat to draw them. They go above the
 *  opening fence, where one word can be the language, and below the closing one. Null where they can go
 *  in as they are. `gone`: what they replaced, which `text` no longer has; when it took the line break
 *  ahead of the closing fence, or after the opening one, they are code and only get that back. `beside`: a place next to that
 *  line, on the side the words go, or null where they are code. */
export function offFence(text: string, at: number, words: string, gone = ""): (DraftEdit & { beside: number | null }) | null {
  const line = linesAt(text, at, at)[0];
  const [, lead, fence, after] = FENCED.exec(text.slice(line.start, line.end)) ?? [];
  if (!fence) return null;
  const spans = formatSpans(text).filter((s) => s.kind === "fence" && s.close);
  const opens = spans.some((s) => line.start <= s.start && s.start < line.end);
  // Backticks after an opening fence can be inline code on one line.
  if (opens ? after.includes("`") : !spans.some((s) => line.start < s.end && s.end <= line.end)) return null;
  const from = line.start + lead.length;
  const past = at - from - fence.length;
  const broke = !opens && at <= from && words && /\n[ >]*$/.exec(gone)?.[0];
  const first = opens && at === line.end && words && gone.startsWith("\n") ? "\n" : "";
  if (broke || first) {
    const { quote } = fenceTail(lead);
    // In a quote, each line gets its marks unless it came with them. The first one's can have stayed.
    const marks = new RegExp(`^(?: {0,3}>(?: |$)){${quote.split(">").length - 1}}`);
    const lines = (first ? words.replace(/^\n/, "") : words).replace(quote ? /\n[ >]*$/ : /\n$/, "").split("\n").map((l) => (quote ? l.replace(marks, "") : l));
    const code = lines.map((l, i) => (i || first || at === line.start ? quote + l : l)).join("\n");
    const to = at + first.length + code.length;
    return { start: at, end: at, insert: first + code + (broke || ""), from: to, to, beside: null };
  }
  // Ahead of the fence, a space, a quote mark and a whole line of its own leave it a fence.
  if (!words || (at <= from && (/^>?\s*$/.test(words) || ((!lead || at === line.start) && words.endsWith("\n"))))) return null;
  // What is put in at once, unlike a key, doesn't carry on a language.
  const alone = past < 0 || (opens && isTag(after) && words.trim().length > 1 && !isTag(words.split("\n")[0]));
  const own = alone ? words : after.slice(0, past) + words + after.slice(past);
  if (!alone && (opens ? isTag(own.split("\n")[0]) || !(isTag(after) || isForeign(after)) : !own.trim())) return null;
  const tail = alone ? 0 : after.length - past;
  const quote = opens ? lead : fenceTail(lead).quote;
  const put = (tail ? own : own.replace(/\n+$/, "")).trimStart().split("\n").join(`\n${quote}`);
  const kept = alone ? text.slice(line.start, line.end) : lead + fence;
  const head = opens ? quote : `${kept}\n${quote}`;
  const to = line.start + head.length + put.length - tail;
  return { ...line, insert: `${head}${put}${opens ? `\n${kept}` : ""}`, from: to, to, beside: opens ? line.start : line.end };
}

/** What an insertion that made `text` of `was`, up to `caret`, leaves to do on a code block's fences. */
export function typedOnFence(was: string, text: string, caret: number, ends: Ends): Followed | null {
  const { same, after } = unchanged(was, text, caret);
  // At least a letter went in: over a selection it can be the one that was there.
  const at = Math.max(0, Math.min(same, caret - 1));
  const words = text.slice(at, text.length - after);
  const off = offFence(text.slice(0, at) + text.slice(text.length - after), at, words, was.slice(at, was.length - after));
  if (!off || was === text || off.insert === text.slice(off.start, off.end + words.length)) return null;
  const edit = { start: off.start, end: off.end + words.length, insert: off.insert, from: off.from, to: off.to };
  return { edit, ends: endsAfter(ends, edit, "", false) };
}

/** The words on the opening line of `block` moved above it, where they can't be the block's own. */
function openBreak(text: string, block: FormatSpan): DraftEdit | null {
  if (block.kind !== "fence" || !block.close) return null;
  const line = linesAt(text, block.start, block.start)[0];
  const [, lead, fence, after] = FENCED.exec(text.slice(line.start, line.end)) ?? [];
  if (!fence || !isForeign(after)) return null;
  return { ...line, insert: `${lead}${after.trim()}\n${lead}${fence}`, from: line.end, to: line.end };
}

/** `text` with the words on each code block's fences on lines of their own, but for those with a name
 *  the fence hid: one that would then be mentioned, or change who it goes to. The box showed neither. */
function offFences(text: string, goesTo: (text: string) => string): string {
  let out = text;
  // Last first, so that a move leaves the places of those before it as they were.
  for (const edit of formatSpans(text).flatMap((s) => [openBreak(text, s), fenceBreak(text, s)]).reverse()) {
    if (!edit) continue;
    const moved = out.slice(0, edit.start) + edit.insert + out.slice(edit.end);
    if (authoredMentions(moved).join() === authoredMentions(out).join() && goesTo(moved) === goesTo(out)) out = moved;
  }
  return out;
}

/** What the item after the one on `line` begins with, or "" when `line` is no item. */
function nextMarker(line: string): string {
  const lead = LEAD.exec(line)![0];
  const marker = ITEM.exec(line.slice(lead.length))?.[0];
  return marker ? lead + marker.replace(/^\d+/, (n) => String(Number(n) + 1)) : "";
}

/** `text` with its formats closed up. At each of `ends`, the last spaces of the format's words go after its marker,
 *  which would show beside one, and a pair with no words goes. Marks a person typed stay as they are. */
export function tidied(text: string, ends: Ends): string {
  // The inner of two formats first: an empty pair hides the spaces of the one it is in.
  for (let left = settled(ends, text).filter((e) => !e.sure).map((e) => e.at); left.length; ) {
    const now = tidiedAt(text, left[0]);
    left = [...followEnds(left.slice(1), text, now)];
    text = now;
  }
  return text;
}

function tidiedAt(text: string, at: number): string {
  const { pairs, held } = atCaret(text, at);
  const pair = pairs[pairs.length - 1];
  if (pair) {
    const now = text.slice(0, pair.start) + text.slice(pair.end - 1);
    // The format it was in can end there too.
    return held.some((s) => s.end - s.close === pair.end - 1) ? tidiedAt(now, pair.start) : now;
  }
  for (const s of held) {
    const edit = s.kind === "code" ? null : endAt(text, held, s, at);
    if (edit?.insert) return text.slice(0, edit.start) + edit.insert + text.slice(edit.end);
  }
  return text;
}

/** `toggleFormat`, for a draft that has to go on reaching whoever it does. Words that name them, where
 *  the format would hide them, stay ahead of it: on a line of their own, for a list or code block. */
function pastNames(text: string, start: number, end: number, f: Format, goesTo: (draft: string) => string): DraftEdit | null {
  const edit = toggleFormat(text, start, end, f);
  // A pair at a caret shows who once words are in it, and taking a format off shows what it hid.
  if (!edit || (start === end && isInline(f)) || formatsAt(text, start, end).has(f)) return edit;
  // Whoever a draft reaches that names no one, such as an agent being answered, isn't named here.
  const unnamed = new Set(goesTo("x").split("\n"));
  const named = goesTo(text).split("\n").filter((to) => !unnamed.has(to));
  // Naming someone more is no harm: words that ask them can end just ahead of the code ("…, otter?").
  const keeps = (e: DraftEdit) => {
    const next = new Set(goesTo(text.slice(0, e.start) + e.insert + text.slice(e.end)).split("\n"));
    return named.every((to) => next.has(to));
  };
  if (keeps(edit)) return edit;
  const lines = linesAt(text, start, end);
  const from = isInline(f) ? start : lines[0].start;
  const words = [...text.slice(from, isInline(f) ? end : lines[f === "fence" ? lines.length - 1 : 0].end).matchAll(/\S+/g)];
  // A name is among the first words, or the last, or has its "@". Each is tried once, and only so many:
  // every try reads the whole draft.
  const seen = new Set<string>();
  const tries = words.filter((w, i) => i < 6 || i === words.length - 1 || (w[0].includes("@") && !seen.has(w[0]) && seen.add(w[0])));
  for (const w of tries.slice(0, 40)) {
    const cut = from + w.index + w[0].length;
    let rest = cut;
    while (/[^\S\n]/.test(text[rest] ?? "")) rest++;
    let e: DraftEdit | null;
    if (isInline(f)) e = rest < end ? toggleFormat(text, rest, end, f) : null;
    else {
      if (text[rest] === "\n" && end > rest) rest++;
      // A format the break falls in closes ahead of it and opens again after it.
      const over = formatSpans(text).filter((s) => isInline(s.kind) && s.start < cut && rest < s.end - s.close).sort((a, b) => a.start - b.start || b.end - a.end);
      const above = text.slice(0, cut) + over.map((s) => text.slice(s.end - s.close, s.end)).reverse().join("");
      const below = over.map((s) => text.slice(s.start, s.start + s.open)).join("");
      const split = `${above}\n${below}${text.slice(rest)}`;
      const moved = (at: number) => Math.max(at - rest, 0) + above.length + 1 + below.length;
      const put = toggleFormat(split, moved(start), moved(end), f);
      const next = put && split.slice(0, put.start) + put.insert + split.slice(put.end);
      const { same: ahead, after } = unchanged(text, next ?? text);
      e = put && next !== null ? { start: ahead, end: text.length - after, insert: next.slice(ahead, next.length - after), from: put.from, to: put.to } : null;
    }
    if (e && keeps(e)) return e;
  }
  return null;
}

/** What pressing `f` does in a box that follows `ends`. The formats the caret has left are tidied in
 *  the same edit: a mark of theirs beside a space would be read with the new one's. So are those a
 *  selection or a code block takes in, whose ends can't be followed through all it changes. A list
 *  at a caret changes only the start of its line, so only a mark right there is tidied. */
export function press(text: string, start: number, end: number, f: Format, ends: Ends, goesTo: (draft: string) => string = () => ""): Followed | null {
  const all = start !== end || f === "fence";
  const list = !all && (f === "ul" || f === "ol") ? text.lastIndexOf("\n", start - 1) + 1 : null;
  let [left, from, to, still] = [text, start, end, ends];
  const sure = new Set(settled(ends, text).filter((e) => e.sure).map((e) => e.at));
  for (const at of [...ends].sort((a, b) => b - a)) {
    if (sure.has(at)) continue;
    if (list !== null ? at !== list : !all && at === start) continue;
    const next = tidied(left, [at]);
    if (next === left) continue;
    const { same, after } = unchanged(left, next);
    const moved = (pos: number) => (pos <= same ? pos : next.length - Math.min(after, left.length - pos));
    [left, from, to, still] = [next, moved(from), moved(to), [...followEnds(still, left, next), ...movedEnds(still.filter((x) => x > same && x < left.length - after), left, next)]];
  }
  const e = pastNames(left, from, to, f, goesTo);
  if (!e) return null;
  const now = left.slice(0, e.start) + e.insert + left.slice(e.end);
  // Each format a selection takes ends where its own marks do, and so does one it had, whose marks
  // the new ones can go around. In a run of marks (`***`) the draft says which are whose.
  const inEdit = still.filter((x) => x >= e.start && x < e.end);
  const kinds = new Set([f, ...settled(inEdit, left).map((x) => x.span?.kind)]);
  let last = e.start + e.insert.length;
  while (marked(now, last)) last++;
  const put = start !== end ? formatSpans(now).filter((s) => kinds.has(s.kind) && isInline(s.kind) && s.end - s.close >= e.start && s.end <= last) : [];
  still = settled(nested([...put.map((s) => s.end - s.close), ...endsAfter(still, e, now, f !== "ul" && f !== "ol" && f !== "fence"), ...movedEnds(inEdit, left, now)], now, e.to), now).map((x) => x.at);
  if (left === text) return { edit: e, ends: still };
  const { same, after } = unchanged(text, now);
  return { edit: { start: same, end: text.length - after, insert: now.slice(same, now.length - after), from: e.from, to: e.to }, ends: still };
}

/** The formats on at the selection: every word of it has each one. */
export function formatsAt(text: string, start: number, end: number): Set<Format> {
  const caret = start === end ? atCaret(text, start) : null;
  if (caret?.pairs.length) return new Set(caret.spans.map((s) => s.kind).filter((k): k is Format => k !== "heading" && k !== "table"));
  const spans = formatSpans(text);
  const on = new Set<Format>();
  const lines = linesAt(text, start, end).filter((l, _, all) => all.length === 1 || (text.slice(l.start, l.end).trim() && !setApart(spans, l)));
  for (const f of ["ol", "ul"] as const) if (lines.length && lines.every((l) => spans.some((s) => s.kind === f && covers(l, s)))) on.add(f);
  if (spans.some((s) => s.kind === "fence" && covers(s, { start, end }))) on.add("fence");
  for (const f of ["strong", "em", "del", "code"] as const) {
    const parts = start === end ? [{ start, end }] : pieces(text, start, end, spans, f);
    if (caret?.held.some((s) => s.kind === f) || (parts.length && parts.every((p) => holding(spans, f, p, start === end)))) on.add(f);
  }
  return on;
}

/** The span of format `f` that holds `p`. A caret counts just past the markers too, where a person
 *  who finished the words has it, but not outside them. Words in several formats are held by each,
 *  the ones whose markers are inside `p` with the words too. */
function holding(spans: readonly FormatSpan[], f: Format, p: Line, caret: boolean): FormatSpan | undefined {
  if (caret) return spans.find((s) => s.kind === f && s.start < p.start && p.start < s.end);
  for (let held = p; ; ) {
    const on = spans.find((s) => s.kind === f && covers(s, held));
    if (on) return on;
    const next = spans.find((s) => isInline(s.kind) && s.kind !== "code" && s.start === held.start && s.end === held.end);
    if (!next) return undefined;
    held = inside(next);
  }
}

/** The draft with the markers of `gone` off. Formats those kept apart can then run into each other
 *  (`*~~**a** b~~*` would leave `***a** b*`), and words that were code can hold a format's
 *  marker. So the bold and italic there take whichever of their markers keep every format
 *  reading as it did. Null where none do. */
function withoutFormats(text: string, spans: readonly FormatSpan[], gone: FormatSpan[], sel: Line): DraftEdit | null {
  const off = gone.flatMap((s) => takeOff(text, s));
  const removed = new Uint8Array(text.length);
  for (const c of off) removed.fill(1, c.at, c.at + c.remove);
  /** Where each offset of `text` is once they are off. */
  const place = new Int32Array(text.length + 1);
  for (let i = 0; i < text.length; i++) place[i + 1] = place[i] + 1 - removed[i];
  const left = new Set(gone);
  // Formats in one run of touching ones can upset each other, and no others. Every run tries its
  // combinations at once, so the draft is read a few times in all, however many runs there are.
  const runs: { end: number; keep: FormatSpan[]; swap: FormatSpan[]; done: FormatSpan[] | null }[] = [];
  for (const s of spans) {
    if (s.kind !== "strong" && s.kind !== "em" && s.kind !== "del") continue;
    let run = runs[runs.length - 1];
    if (!run || s.start > run.end) runs.push((run = { end: s.end, keep: [], swap: [], done: null }));
    run.end = Math.max(run.end, s.end);
    if (left.has(s)) continue;
    run.keep.push(s);
  }
  const most = 5;
  for (let combo = 0; combo < 1 << most; combo++) {
    const picks = runs.map((r) => r.done ?? r.swap.filter((_, i) => combo & (1 << i)));
    const edit = asEdit(text, [...off, ...picks.flat().flatMap((s) => {
      const insert = (text[s.start] === "*" ? "_" : "*").repeat(s.open);
      return [{ at: s.start, remove: s.open, insert }, { at: s.end - s.close, remove: s.close, insert }];
    })], sel);
    if (!edit) return null;
    const now = text.slice(0, edit.start) + edit.insert + text.slice(edit.end);
    const drawn = new Set(formatSpans(now).map((s) => `${s.kind} ${s.start} ${s.end}`));
    runs.forEach((r, i) => {
      const reads = (s: FormatSpan) => drawn.has(`${s.kind} ${place[s.start]} ${place[s.end]}`) &&
        (!joinsName(now, place[s.end - s.close]) || joinsName(text, s.end - s.close));
      r.done = r.keep.every(reads) ? picks[i] : null;
      // The broken ones first; one that reads well may have to make room for another's new marker.
      if (!combo && !r.done) r.swap = [...r.keep.filter((s) => !reads(s)), ...r.keep.filter(reads)].filter((s) => s.kind !== "del").slice(0, most);
    });
    if (runs.every((r) => r.done)) return edit;
    if (runs.some((r) => !r.done && combo + 1 >= 1 << r.swap.length)) return null;
  }
  return null;
}

/** Ends format `s` at the caret, where its words end there, so what is typed next is plain. Spaces
 *  they end with go after its marker, which formats nothing beside one. Null from elsewhere. */
function endAt(text: string, spans: readonly FormatSpan[], s: FormatSpan, caret: number): DraftEdit | null {
  for (let at = caret; at !== s.end - s.close; ) {
    const inner = spans.find((o) => isInline(o.kind) && o.end - o.close === at && covers(inside(s), o));
    if (!inner) return null;
    at = inner.end;
  }
  const words = text.slice(s.start + s.open, caret).trimEnd().length + s.start + s.open;
  if (words < caret && joinsName(text.slice(0, words) + text.slice(caret), words)) return null;
  const insert = words < caret ? text.slice(caret, s.end) + text.slice(words, caret) : "";
  return insert ? { start: words, end: s.end, insert, from: s.end, to: s.end } : { start: caret, end: caret, insert, from: s.end, to: s.end };
}

/** What pressing format `f` does to the draft with `start` to `end` selected, or null for nothing. */
export function toggleFormat(text: string, start: number, end: number, f: Format): DraftEdit | null {
  if (f === "fence") return toggleFence(text, start, end);
  if (!isInline(f)) return toggleList(text, start, end, f);
  const sel = { start, end };
  // Beside an empty pair the draft reads another way than it will with words there (a line of four
  // tildes opens a code block), so what holds the caret comes from there.
  const caret = start === end ? atCaret(text, start) : null;
  if (caret?.pairs.length) {
    const on = caret.pairs.find((s) => s.kind === f) ?? caret.spans.find((s) => s.kind === f);
    if (on) return asEdit(text, takeOff(text, { ...on, end: on.end - 1 }), sel);
  }
  const spans = caret?.pairs.length ? caret.spans : formatSpans(text);
  // Code shows its words as written: another format's markers would show there too.
  if (start === end && spans.some((s) => s.kind === "fence" && s.start <= start && start <= s.end)) return null;
  const inCode = f !== "code" && spans.some((s) => s.kind === "code" && covers(inside(s), sel));
  if (start === end) {
    const held = caret!.held.find((s) => s.kind === f);
    const on = holding(spans, f, sel, true) ?? held;
    if (on) return endAt(text, held ? caret!.held : spans, held ?? on, start) ?? withoutFormats(text, spans, [on], sel);
    if (inCode || cutName(text, start)) return null;
    // Right after its words the format goes on.
    const before = spans.find((s) => s.kind === f && s.end === start);
    if (before) return { start, end, insert: "", from: before.end - before.close, to: before.end - before.close };
    // Beside another marker a pair can run into it, and inside one it would break it: words typed in
    // the pair have to take the format, and leave no more marks showing than there were.
    const shown = showing(text);
    const [ahead, after] = [text.slice(0, start), text.slice(end)];
    for (const m of f === "code" ? ["`"] : MARKERS[f]) {
      const at = start + m.length;
      if (atCaret(ahead + m + m + after, at).pairs.some((s) => s.kind === f) && showing(`${ahead}${m}x${m}${after}`) <= shown) return { start, end, insert: m + m, from: at, to: at };
    }
    return null;
  }
  const parts = pieces(text, start, end, spans, f);
  const on = parts.map((p) => holding(spans, f, p, false));
  if (parts.length && on.every(Boolean)) return withoutFormats(text, spans, [...new Set(on as FormatSpan[])], sel);
  if (inCode) return null;
  const off = parts.filter((_, i) => !on[i]);
  const markers = f === "code" ? ["`"] : MARKERS[f];
  // Every part starts with the same markers, and the ones that don't come out right take the next.
  // A part can upset its neighbours, so each is judged again after a switch: a few reads of the
  // draft in all, however many parts there are.
  const was = markersIn(text, spans);
  for (let first = 0; first < markers.length; first++) {
    const pick = off.map(() => first);
    for (let round = 0; round < 2 * markers.length; round++) {
      const changes = off.map((p, i) => put(text, spans, p, f, markers[pick[i]]));
      const { well, bad } = judge(text, was, changes, off, f);
      if (well) {
        const edit = asEdit(text, changes.flat(), sel);
        if (!edit) return null;
        // Code widened over a format it cuts can take in a name that wasn't selected.
        const kept = new Set([...authoredMentions(text.slice(0, edit.start) + edit.insert + text.slice(edit.end)), ...authoredMentions(text.slice(start, end))]);
        return authoredMentions(text).every((m) => kept.has(m)) ? edit : null;
      }
      if (!bad.length || off.length < 2) break;
      for (const i of bad) pick[i] = (pick[i] + 1) % markers.length;
    }
  }
  return null;
}

/** 1 for each character of `text` that is an inline format's marker, else 0. */
function markersIn(text: string, spans: readonly FormatSpan[]): Uint8Array {
  const out = new Uint8Array(text.length);
  for (const s of spans) {
    if (!isInline(s.kind)) continue;
    out.fill(1, s.start, s.start + s.open);
    out.fill(1, s.end - s.close, s.end);
  }
  return out;
}

/** How the draft reads once `changes[i]` put format `f` on each `parts[i]`. A part is bad when a
 *  marker put round it shows, when a word of it isn't in `f` (another format's marker needn't be),
 *  or when a character of it reads another way than it did (code shows its words as written, so not
 *  there). It is well when no part is bad and the characters outside them read as they did too.
 *  `was` is `markersIn` the draft. */
function judge(text: string, was: Uint8Array, changes: Change[][], parts: Line[], f: InlineFormat): { well: boolean; bad: number[] } {
  let now = "";
  let from = 0;
  const added: Line[][] = [];
  /** Where each character of `text` is in `now`, or -1 for one taken out. */
  const place = new Int32Array(text.length);
  const keep = (to: number) => {
    for (let i = from; i < to; i++) place[i] = now.length + i - from;
    now += text.slice(from, to);
    from = to;
  };
  for (const own of changes) {
    const here: Line[] = [];
    for (const c of [...own].sort((a, b) => a.at - b.at)) {
      keep(c.at);
      here.push({ start: now.length, end: now.length + c.insert.length });
      now += c.insert;
      place.fill(-1, c.at, c.at + c.remove);
      from = c.at + c.remove;
    }
    added.push(here);
  }
  keep(text.length);
  const spans = formatSpans(now);
  const marker = markersIn(now, spans);
  const inFormat = new Uint8Array(now.length);
  for (const s of spans) if (s.kind === f) inFormat.fill(1, s.start, s.end);
  const same = (i: number) => f === "code" || place[i] < 0 || marker[place[i]] === was[i];
  const bad = parts.flatMap((p, n) => {
    for (const a of added[n]) {
      if (joinsName(now, a.start)) return [n];
      // Code's markers can hold a space beside a backtick of its words', which doesn't show.
      for (let i = a.start; i < a.end; i++) if (!marker[i] && !(f === "code" && now[i] === " ")) return [n];
    }
    for (let i = p.start; i < p.end; i++) if (!same(i) || (place[i] >= 0 && !was[i] && !inFormat[place[i]])) return [n];
    return [];
  });
  return { well: !bad.length && place.every((_, i) => same(i)), bad };
}

/** The changes that put `marker` around `p`. */
function put(text: string, spans: readonly FormatSpan[], p: Line, f: InlineFormat, marker: string): Change[] {
  // The same format on part of it goes: one pair of markers holds it all.
  const within = spans.filter((s) => s.kind === f && covers(p, s));
  const words = text.slice(p.start, p.end);
  let mark = marker;
  let pad = "";
  if (f === "code" && words.includes("`") && !within.length) {
    mark = "`".repeat(longestTicks(words) + 1);
    pad = " ";
  }
  const cuts = within.flatMap((s) => takeOff(text, s));
  const first = cuts.find((c) => c.at === p.start);
  const last = cuts.find((c) => c.at + c.remove === p.end);
  if (first) first.insert = mark + pad;
  else cuts.push({ at: p.start, remove: 0, insert: mark + pad });
  if (last) last.insert = pad + mark;
  else cuts.push({ at: p.end, remove: 0, insert: pad + mark });
  return cuts;
}

function toggleList(text: string, start: number, end: number, f: "ol" | "ul"): DraftEdit | null {
  const spans = formatSpans(text);
  const all = linesAt(text, start, end);
  const lines = all.filter((l) => !setApart(spans, l) && (all.length === 1 || text.slice(l.start, l.end).trim()));
  if (!lines.length) return null;
  const on = lines.every((l) => spans.some((s) => s.kind === f && covers(l, s)));
  const above = /(?:^|\n)[ \t>]*(\d{1,9})[.)]\s[^\n]*\n$/.exec(text.slice(0, lines[0]?.start ?? 0));
  let n = above ? Number(above[1]) : 0;
  const changes = lines.map((l) => {
    const words = text.slice(l.start, l.end);
    const lead = LEAD.exec(words)![0].length;
    const old = ITEM.exec(words.slice(lead))?.[0].length ?? 0;
    return { at: l.start + lead, remove: old, insert: on ? "" : f === "ul" ? "- " : `${++n}. ` };
  });
  return asEdit(text, changes, { start, end });
}

/** The words on a code block's closing line, and the quote they are in: a line that starts with the
 *  fence closes the block, with words after it or not. */
function fenceTail(line: string): { quote: string; after: string } {
  const [, quote, after] = /^((?: {0,3}>(?: |$))*)\s*(?:`+|~+)?\s*([^]*)$/.exec(line)!;
  return { quote, after };
}

/** What an opening fence can name that goes with it. Anything else there may be code joined onto its line. */
const LANGUAGES = new Set("bash c cpp cs csharp css diff go graphql html ini java javascript js json jsonc jsx kotlin kt lua markdown md objc php plaintext powershell py python r rb rs ruby rust scss sh shell sql swift text toml ts tsx txt typescript xml yaml yml zsh".split(" "));

/** Whether what comes after an opening fence is code joined onto its line. */
const isCode = (after: string) => !!after.trim() && !LANGUAGES.has(after.trim().toLowerCase());

/** Where the line joined onto the opening fence of `block` starts, when it starts with the fence's own
 *  character and so makes the fence read as longer than the one that closes it. `end`: where the block
 *  ends with that line on its own; until then it reads as running on over all that follows. */
function joinedAt(text: string, block: FormatSpan): { at: number; quote: string; end: number } | null {
  if (block.close) return null;
  const [, lead, fence, after] = /^(.*?)(`{4,}|~{4,})(.*)/.exec(text.slice(block.start, block.start + block.open)) ?? [];
  // A language's name there can be a longer fence's own, not closed yet.
  if (!fence || !isCode(after)) return null;
  const { quote } = fenceTail(text.slice(text.lastIndexOf("\n", block.start - 1) + 1, block.start) + lead);
  for (let n = fence.length - 1; n >= 3; n--) {
    const at = block.start + lead.length + n;
    const apart = `${text.slice(0, at)}\n${quote}${text.slice(at)}`;
    const fences = formatSpans(apart).filter((s) => s.kind === "fence");
    const whole = fences.find((s) => s.start === block.start && s.close);
    // No language holds the fence's character. Without one, a fence then left open was held by a longer one.
    if (whole && (after.includes(fence[0]) || fences.every((s) => s.close || s.start < block.start))) return { at, quote, end: whole.end };
  }
  return null;
}

function toggleFence(text: string, start: number, end: number): DraftEdit | null {
  const spans = formatSpans(text);
  const on = spans.find((s) => s.kind === "fence" && covers(s, { start, end }));
  const joined = on && joinedAt(text, on);
  if (joined) {
    // Taken off as it was before the join, with the joined line on a line of its own.
    const line = `\n${joined.quote}`;
    const moved = (n: number) => (n < joined.at ? n : n + line.length);
    const apart = text.slice(0, joined.at) + line + text.slice(joined.at);
    // A caret below the block stays there.
    const past = (n: number) => Math.max(0, moved(n) - joined.end);
    const off = toggleFence(apart, moved(start) - past(start), moved(end) - past(end));
    return off && { ...off, end: off.end - line.length, from: off.from + past(start), to: off.to + past(end) };
  }
  if (on) {
    const last = on.close ? text.lastIndexOf("\n", on.end - 1) : on.end;
    const line = text.slice(on.start, Math.min(on.start + on.open, last));
    const [, lead, fence, joined] = /^(.*?)((?:`{3,}|~{3,})[ \t]*)(.*)/.exec(line) ?? ["", "", "", ""];
    const code = isCode(joined);
    const first = on.start + (code ? lead.length + fence.length : line.length);
    const kept = code ? lead : "";
    const { quote, after } = fenceTail(on.close ? text.slice(last + 1, on.end) : "");
    const insert = kept + text.slice(first, last) + (after ? `\n${quote}${after}` : "");
    const put = (n: number) => on.start + (after && n > last ? insert.length - Math.min(after.length, on.end - n) : kept.length + Math.max(0, Math.min(last - first, n - first)));
    return { start: on.start, end: on.end, insert, from: put(start), to: put(end) };
  }
  // A block the selection cuts through goes in whole: half of its fence would close this one.
  const cut = spans.filter((s) => s.kind === "fence" && s.start < end && start <= s.end);
  const lines = linesAt(text, Math.min(start, ...cut.map((s) => s.start)), Math.max(end, ...cut.map((s) => s.end)));
  const from = lines[0].start;
  const to = lines[lines.length - 1].end;
  const line = text.slice(from, to);
  // The marker of a list's new item goes: it would be code. A number alone can be words, as in `toSend`.
  const above = text.slice(0, Math.max(from - 1, 0));
  const empty = start === end && above.trim() !== "" && (/^[-*+]\s+$/.test(line.slice(LEAD.exec(line)![0].length)) || (line !== "" && line === nextMarker(above.slice(above.lastIndexOf("\n") + 1))));
  const words = empty ? fenceTail(line).quote : line;
  // In a quote, the fence's own lines are quoted too.
  const first = /^(?: {0,3}>(?: |$))*/m.exec(words)![0];
  const same = new RegExp(`^(?: {0,3}>(?: |$)){${first.split(">").length - 1}}`);
  const quote = first && lines.every((l) => same.test(text.slice(l.start, l.end))) ? `${first.trimEnd()} ` : "";
  const mark = "`".repeat(Math.max(2, longestTicks(words)) + 1);
  const open = `${quote}${mark}\n`;
  const at = (n: number) => open.length + (empty ? Math.min(n, from + words.length) : n);
  return { start: from, end: to, insert: `${open}${words}\n${quote}${mark}`, from: at(start), to: at(end) };
}

/** What a new line at the caret does where it isn't a plain line break. In a list it starts the next
 *  item, or, on an item with no words yet, ends the list. Formats that hold the caret end before the
 *  break, and start again after it if words of theirs follow: their markers don't reach over a
 *  paragraph or a list item. Where a marker would change whom the draft names, the break is plain.
 *  Marks a person typed that format nothing yet stay as they are. */
export function nextItem(text: string, start: number, end: number, ends: Ends): Followed | null {
  if (start !== end) return null;
  const made = ends.includes(start);
  const real = made && atCaret(text, start).pairs.length ? [] : formatSpans(text);
  if (real.some((s) => s.kind === "fence" && s.start <= start && start <= s.end)) return null;
  // Out of a marker the caret is in the middle of.
  let at = start;
  for (const s of real) {
    if (!isInline(s.kind)) continue;
    if (s.start < at && at < s.start + s.open) at = s.start;
    else if (s.end - s.close < at && at < s.end) at = s.end;
  }
  const on = atCaret(text, at);
  const pairs = made ? on.pairs : [];
  const held = made ? on.held : on.held.filter((s) => real.some((r) => r.start === s.start && r.end === s.end));
  // An empty pair goes.
  const pair = pairs[pairs.length - 1];
  const [a, b] = pair ? [pair.start, pair.end - 1] : [at, at];
  // Each line of a quote has its own `>`, which markers can't go around.
  if (held.some((s) => /\n {0,3}>/.test(text.slice(s.start, s.end)))) return null;
  let [from, to, close, open] = [a, b, "", ""];
  // Where the formats that end before the break do, counted from there.
  const closed: number[] = [];
  for (const s of [...held].reverse()) {
    // A marker formats nothing beside a space.
    while (from > s.start + s.open && /\s/.test(text[from - 1])) from--;
    while (to < s.end - s.close && /\s/.test(text[to])) to++;
    const first = from <= s.start + s.open;
    const last = to >= s.end - s.close;
    const pad = s.kind === "code" && s.open > 1 ? " " : "";
    if (!first) {
      if (made || ends.includes(s.end - s.close)) closed.push(close.length + pad.length);
      close += pad + text.slice(s.end - s.close, s.end);
    }
    if (!last) open = text.slice(s.start, s.start + s.open) + pad + open;
    if (first) from = s.start;
    if (last) to = s.end;
  }
  const line = linesAt(text, a, a)[0];
  const words = text.slice(line.start, line.end);
  const lead = LEAD.exec(words)![0];
  const marker = ITEM.exec(words.slice(lead.length))?.[0] ?? "";
  const item = line.start + lead.length;
  const inItem = marker && from >= item + marker.length;
  if (!inItem && from === start && to === start && !close && !open) return null;
  if (inItem && from === item + marker.length && to === line.end && !close && !open) {
    const edit = { start: item, end: line.end, insert: "", from: item, to: item };
    return { edit, ends: endsAfter(ends, edit, "", false) };
  }
  const next = `\n${inItem ? nextMarker(words) : ""}`;
  // Line breaks already there, before and after the caret, stay.
  const breaks = (part: string) => part.replace(/[^\n]/g, "");
  const above = close + (from < a ? breaks(text.slice(from, a)) : "") + next;
  const below = to > b ? breaks(text.slice(b, to)) : "";
  if (held.length && authoredMentions(text.slice(0, from) + above + below + open + text.slice(to)).join() !== authoredMentions(text).join()) return null;
  const caret = from + above.length + (below ? 0 : open.length);
  const edit = { start: from, end: to, insert: above + below + open, from: caret, to: caret };
  return { edit, ends: [...endsAfter(ends, edit, "", false), ...closed.map((at) => from + at)] };
}
