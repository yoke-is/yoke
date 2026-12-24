// What the message box's format buttons and keys do to a draft, apart from the DOM. The draft is
// Markdown text, and formatSpans (../markdown) says what of it the sent message will format, so a
// button reads as on, and takes a format off, exactly where the message would show it.
import { formatSpans, type FormatSpan } from "../markdown";

export type Format = "strong" | "em" | "del" | "ol" | "ul" | "code" | "fence";
type InlineFormat = "strong" | "em" | "del" | "code";

/** Put `insert` in place of characters `start` to `end`, then select `from` to `to`. */
export type DraftEdit = { start: number; end: number; insert: string; from: number; to: number };

const MARKER: Record<Exclude<InlineFormat, "code">, string> = { strong: "**", em: "*", del: "~~" };
/** Markers to try in turn: beside a `*` of the words' own, one kind can read as part of it. */
const MARKERS: Record<Exclude<InlineFormat, "code">, string[]> = { strong: ["**", "__"], em: ["*", "_"], del: ["~~"] };
const isInline = (f: string): f is InlineFormat => f === "strong" || f === "em" || f === "del" || f === "code";

/** A quote's `>` markers and the indent at a line's start. */
const LEAD = /^(?: {0,3}> ?)*\s*/;
/** What starts a list item or a heading. */
const ITEM = /^(?:[-*+]|\d{1,9}[.)])\s+/;
const BLOCK_START = /^(?:(?:[-*+]|\d{1,9}[.)]|#{1,6})\s+)/;

type Line = { start: number; end: number };
/** The lines `start` to `end` touches. */
function linesAt(text: string, start: number, end: number): Line[] {
  const out: Line[] = [];
  let at = text.lastIndexOf("\n", start - 1) + 1;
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

const takeOff = (s: FormatSpan): Change[] => [{ at: s.start, remove: s.open, insert: "" }, { at: s.end - s.close, remove: s.close, insert: "" }];

/** The parts of the selection an inline format goes on: on each line, the words without the line's
 *  bullet, number or `#`, the spaces around them, or half of a format they cut through. */
function pieces(text: string, start: number, end: number, spans: readonly FormatSpan[]): Line[] {
  const out: Line[] = [];
  for (const line of linesAt(text, start, end)) {
    const words = text.slice(line.start, line.end);
    const lead = LEAD.exec(words)![0].length;
    const first = line.start + lead + (BLOCK_START.exec(words.slice(lead))?.[0].length ?? 0);
    const p = { start: Math.max(start, first), end: Math.min(end, line.end) };
    while (p.start < p.end && /\s/.test(text[p.start])) p.start++;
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

/** The formats whose markers sit either side of a caret with nothing between them yet. */
function waiting(text: string, at: number): Set<InlineFormat> {
  const c = text[at - 1] ?? "";
  let n = 0;
  while (c && text[at - 1 - n] === c && text[at + n] === c) n++;
  const even = text[at - 1 - n] !== c && text[at + n] !== c;
  if (!even) return new Set();
  if (c === "*" && n <= 3) return new Set([...(n >= 2 ? ["strong" as const] : []), ...(n % 2 ? ["em" as const] : [])]);
  return new Set(c === "~" && n === 2 ? ["del"] : c === "`" && n === 1 ? ["code"] : []);
}

/** The formats on at the selection: every word of it has each one. */
export function formatsAt(text: string, start: number, end: number): Set<Format> {
  const pair = start === end ? waiting(text, start) : new Set<Format>();
  if (pair.size) return pair;
  const spans = formatSpans(text);
  const on = new Set<Format>();
  const lines = linesAt(text, start, end).filter((l, _, all) => all.length === 1 || text.slice(l.start, l.end).trim());
  for (const f of ["ol", "ul"] as const) if (lines.every((l) => spans.some((s) => s.kind === f && covers(l, s)))) on.add(f);
  if (spans.some((s) => s.kind === "fence" && covers(s, { start, end }))) on.add("fence");
  const parts = start === end ? [{ start, end }] : pieces(text, start, end, spans);
  for (const f of ["strong", "em", "del", "code"] as const) {
    if (parts.length && parts.every((p) => holding(spans, f, p, start === end))) on.add(f);
  }
  return on;
}

/** The span of format `f` that holds `p`. A caret counts just past the markers too, where a person
 *  who finished the words has it, but not outside them. */
const holding = (spans: readonly FormatSpan[], f: Format, p: Line, caret: boolean) =>
  spans.find((s) => s.kind === f && (caret ? s.start < p.start && p.start < s.end : covers(s, p)));

/** What pressing format `f` does to the draft with `start` to `end` selected, or null for nothing. */
export function toggleFormat(text: string, start: number, end: number, f: Format): DraftEdit | null {
  if (f === "fence") return toggleFence(text, start, end);
  if (!isInline(f)) return toggleList(text, start, end, f);
  const sel = { start, end };
  // Pressed again before anything was written: the markers it put in go. Read before the spans, since
  // an empty pair can read as something else (a line of four tildes opens a code block).
  if (start === end && waiting(text, start).has(f)) {
    const size = f === "code" ? 1 : MARKER[f].length;
    return { start: start - size, end: start + size, insert: "", from: start - size, to: start - size };
  }
  const spans = formatSpans(text);
  // Code shows its words as written: another format's markers would show there too.
  if (spans.some((s) => s.kind === "fence" && s.start < Math.max(end, start + 1) && start < s.end)) return null;
  if (f !== "code" && spans.some((s) => s.kind === "code" && covers(inside(s), sel))) return null;
  if (start === end) {
    const on = holding(spans, f, sel, true);
    if (on) return asEdit(text, takeOff(on), sel);
    const mark = f === "code" ? "`" : MARKER[f];
    return { start, end, insert: mark + mark, from: start + mark.length, to: start + mark.length };
  }
  const parts = pieces(text, start, end, spans);
  const on = parts.map((p) => holding(spans, f, p, false));
  if (parts.length && on.every(Boolean)) return asEdit(text, [...new Set(on as FormatSpan[])].flatMap(takeOff), sel);
  const off = parts.filter((_, i) => !on[i]);
  const markers = f === "code" ? ["`"] : MARKERS[f];
  for (const m of markers) {
    const changes = off.flatMap((p) => put(text, spans, p, f, m));
    if (formatsWell(text, changes, off, f)) return asEdit(text, changes, sel);
  }
  if (off.length < 2 || markers.length < 2) return null;
  // Parts that need different markers: each takes the first that works in its own paragraph, after
  // the parts before it there.
  const chosen: Change[] = [];
  let para = { start: 0, end: -1 };
  let here: Change[] = [];
  let tried: Line[] = [];
  for (const p of off) {
    if (p.start > para.end) {
      const above = text.lastIndexOf("\n\n", p.start - 1);
      const below = text.indexOf("\n\n", p.end);
      para = { start: above === -1 ? 0 : above + 2, end: below === -1 ? text.length : below };
      // Each part reads its paragraph again: past this size a press would hold up the box.
      if (para.end - para.start > 20_000) return null;
      here = [];
      tried = [];
    }
    const words = text.slice(para.start, para.end);
    tried.push({ start: p.start - para.start, end: p.end - para.start });
    const made = markers.map((m) => put(text, spans, p, f, m).map((c) => ({ ...c, at: c.at - para.start }))).find((cs) => formatsWell(words, [...here, ...cs], tried, f));
    if (!made) return null;
    here.push(...made);
    chosen.push(...made.map((c) => ({ ...c, at: c.at + para.start })));
  }
  return formatsWell(text, chosen, off, f) ? asEdit(text, chosen, sel) : null;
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

/** Whether `changes` put format `f` on every one of `parts` and nothing else on the page: each
 *  character they put in reads as a format's marker, so none shows, each one already there reads as it
 *  did (code shows its words as written, so not there), and each part's words are in `f`. */
function formatsWell(text: string, changes: Change[], parts: Line[], f: InlineFormat): boolean {
  const sorted = [...changes].sort((a, b) => a.at - b.at);
  let now = "";
  let from = 0;
  const put: Line[] = [];
  /** Where each character of `text` is in `now`, or -1 for one taken out. */
  const place = new Int32Array(text.length);
  const keep = (to: number) => {
    for (let i = from; i < to; i++) place[i] = now.length + i - from;
    now += text.slice(from, to);
    from = to;
  };
  for (const c of sorted) {
    keep(c.at);
    put.push({ start: now.length, end: now.length + c.insert.length });
    now += c.insert;
    for (let i = c.at; i < c.at + c.remove; i++) place[i] = -1;
    from = c.at + c.remove;
  }
  keep(text.length);
  const spans = formatSpans(now);
  const marker = markersIn(now, spans);
  const inFormat = new Uint8Array(now.length);
  for (const s of spans) if (s.kind === f) inFormat.fill(1, s.start, s.end);
  if (f !== "code") {
    const was = markersIn(text, formatSpans(text));
    if (!place.every((at, i) => at < 0 || marker[at] === was[i])) return false;
  }
  // Code's markers can hold a space beside a backtick of its words', which doesn't show.
  if (!put.every((p) => marker.subarray(p.start, p.end).every((on, i) => on || (f === "code" && now[p.start + i] === " ")))) return false;
  return parts.every((p) => {
    for (let i = p.start; i < p.end; i++) if (place[i] >= 0 && !inFormat[place[i]]) return false;
    return true;
  });
}

/** The changes that put `marker` around `p`. */
function put(text: string, spans: readonly FormatSpan[], p: Line, f: InlineFormat, marker: string): Change[] {
  // The same format on part of it goes: one pair of markers holds it all.
  const within = spans.filter((s) => s.kind === f && covers(p, s));
  const words = text.slice(p.start, p.end);
  let mark = marker;
  let pad = "";
  if (f === "code" && words.includes("`") && !within.length) {
    mark = "`".repeat(Math.max(...[...words.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
    pad = " ";
  }
  const cuts = within.flatMap(takeOff);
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
  if (spans.some((s) => s.kind === "fence" && s.start < Math.max(end, start + 1) && start < s.end)) return null;
  const all = linesAt(text, start, end);
  const lines = all.length === 1 ? all : all.filter((l) => text.slice(l.start, l.end).trim());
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

function toggleFence(text: string, start: number, end: number): DraftEdit | null {
  const spans = formatSpans(text);
  const on = spans.find((s) => s.kind === "fence" && covers(s, { start, end }));
  if (on) {
    const last = on.close ? text.lastIndexOf("\n", on.end - 1) : on.end;
    const first = Math.min(on.start + on.open, last);
    const insert = text.slice(first, last);
    const put = (n: number) => on.start + Math.max(0, Math.min(insert.length, n - first));
    return { start: on.start, end: on.end, insert, from: put(start), to: put(end) };
  }
  const lines = linesAt(text, start, end);
  const from = lines[0].start;
  const to = lines[lines.length - 1].end;
  // In a quote, the fence's own lines are quoted too.
  const quote = /^(?: {0,3}> ?)*/.exec(text.slice(from, to))![0];
  const words = text.slice(from, to);
  const mark = "`".repeat(Math.max(2, ...[...words.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
  const open = `${quote}${mark}\n`;
  const at = (n: number) => open.length + n;
  return { start: from, end: to, insert: `${open}${words}\n${quote}${mark}`, from: at(start), to: at(end) };
}

/** What a new line at the caret does in a list: the next item, or, on an item with no words yet,
 *  the end of the list. Null where it is a plain line break. */
export function nextItem(text: string, start: number, end: number): DraftEdit | null {
  if (start !== end) return null;
  const line = linesAt(text, start, end)[0];
  const words = text.slice(line.start, line.end);
  const lead = LEAD.exec(words)![0];
  const marker = ITEM.exec(words.slice(lead.length))?.[0];
  if (!marker || start < line.start + lead.length + marker.length) return null;
  if (formatSpans(text).some((s) => s.kind === "fence" && s.start <= start && start <= s.end)) return null;
  const from = line.start + lead.length;
  if (words.length === lead.length + marker.length) return { start: from, end: line.end, insert: "", from, to: from };
  const next = `\n${lead}${marker.replace(/^\d+/, (n) => String(Number(n) + 1))}`;
  return { start, end, insert: next, from: start + next.length, to: start + next.length };
}
