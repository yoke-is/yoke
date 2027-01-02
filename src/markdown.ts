// A small, safe Markdown subset for chat messages: paragraphs, bullet and
// numbered lists, tables, fenced code, `>` quotes, headings, bold, italic, ~~strikethrough~~, inline
// code, http(s) links, links to a document in the project's folder, and bare domains such as yoke.is.
// It produces a tree of plain strings, never HTML, so
// the renderer only ever creates text nodes: markup in a message shows as text.

import { trimSpace } from "./whiteSpace";
import { readOnce } from "./readOnce";

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "strong" | "em" | "del"; children: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "link"; href: string; children: Inline[] }
  /** A document in the project's folder, by the path the message gives (`docPath`). */
  | { kind: "doc"; path: string; children: Inline[] };

export type TableBlock = { kind: "table"; align: ("left" | "center" | "right" | null)[]; header: Inline[][]; rows: Inline[][][] };

export type Block =
  | TableBlock
  | { kind: "image"; src: string; alt: string }
  | { kind: "p"; inline: Inline[] }
  /** `level`: how many `#` it was written with, 1 to 6. */
  | { kind: "heading"; level: number; inline: Inline[] }
  | { kind: "ul"; items: Inline[][] }
  | { kind: "ol"; start: number; items: Inline[][] }
  /** `lang`: the fence's language tag (```sh), when it has one. */
  | { kind: "code"; text: string; lang?: string }
  /** Consecutive `>` lines, their markers taken off and read again as blocks of their own. */
  | { kind: "quote"; blocks: Block[] };

/** The URL if it is a plain http(s) one, else null: the same rules the backend opens by. */
export function safeHref(href: string): string | null {
  if (new TextEncoder().encode(href).length > 4096) return null;
  if (/[\s\x00-\x1f\x7f-\x9f]/.test(href) || !/^https?:\/\//i.test(href)) return null;
  try {
    new URL(href);
    return href;
  } catch {
    return null;
  }
}

/** The line a file's path points at (`:12`, `:12:4`, `:12-20`). */
const LINE = /(?::\d+){1,2}(?:-\d+)?$/;

/**
 * The path a link's destination names when it is a file's: from the project's folder, or absolute,
 * without the line it points at. Null for any scheme, a hidden name, a ".." or a name with no
 * ending, and for an email or a web address without a scheme (yoke.is/robots.txt) that has one of
 * DOMAIN_ENDINGS; a folder named like one is written ./yoke.is/. Whether the file may be read is the core's to decide
 * (`document.rs`).
 */
export function docPath(dest: string): string | null {
  const file = dest.replace(/#.*$/, "").replace(LINE, "");
  if (dest.length > 1024 || /^[a-z][a-z0-9+.-]*:/i.test(file)) return null;
  DOMAIN.lastIndex = file.split("/")[0].lastIndexOf("@") + 1;
  const site = DOMAIN.exec(file);
  if (site && /^(?:\/|$)/.test(file.slice(DOMAIN.lastIndex))) return null;
  // Site endings chat doesn't link, and which no text file has.
  if (/^[^/]*\.(?:app|jp)(?:\/|$)/i.test(file)) return null;
  let path: string;
  try {
    path = decodeURIComponent(file).replace(/^\.\//, "");
  } catch {
    return null;
  }
  if (/[\\?\x00-\x1f\x7f-\x9f]/.test(path) || !/\.[a-z][a-z0-9]*$/i.test(path)) return null;
  const names = path.replace(/^\//, "").split("/");
  return names.some((n) => !n || n.startsWith(".") || n === "~") ? null : path;
}

type Bare = { href: string | null; length: number } | null;

/**
 * A bare http(s) URL starting at `at`: a link to itself (`href`); or, for a run too long to
 * open, `href: null` and how far to pass over it as text in one step; or null for anything
 * else. A URL must start a word, and sentence punctuation after it (".", ",", a closing ")"
 * with no "(" inside, quotes, dashes, an ellipsis) is left out.
 */
function bareUrlAt(scan: Scan, at: number): Bare {
  let r = scan.urls.get(at);
  if (r === undefined) {
    const c = scan.s[at] ?? "";
    r = (c === "h" || c === "H" ? findUrl(scan, at) : null) ?? findDomain(scan, at);
    scan.urls.set(at, r);
  }
  return r;
}

/** Whether a bare URL or domain could start at `at`: cheap enough to ask at every character. */
const mayStartBare = (s: string, at: number) => /[a-z0-9]/i.test(s[at] ?? "") && !DOMAIN_AFTER.test(s[at - 1] ?? " ");

/**
 * A bare domain such as `yoke.is` or `github.com/yoke-is/yoke` starting at `at`, linked to its
 * https address. It must start a word that doesn't follow ".", "@", "/", "-" or "_" (so file
 * paths, emails and parts of longer names stay text), and end in one of DOMAIN's endings.
 */
function findDomain(scan: Scan, at: number): Bare {
  DOMAIN.lastIndex = at;
  const host = DOMAIN.exec(scan.s);
  if (!host) return null;
  let end = at + host[0].length;
  if (/[/?#]/.test(scan.s[end] ?? "")) end = scan.urlEnd[end] ?? end;
  if (end - at > MAX_URL) return { href: null, length: end - at };
  const shown = trimUrl(scan.s.slice(at, end));
  const href = safeHref(`https://${shown}`);
  return href ? { href, length: shown.length } : null;
}

function findUrl(scan: Scan, at: number): Bare {
  const s = scan.s;
  if (isWord(s[at - 1]) || !/^https?:\/\//i.test(s.slice(at, at + 8))) return null;
  const end = scan.urlEnd[at] ?? at;
  // One URL per run: a later "https://" inside it belongs to the first, usable or not.
  const first = scan.runStart.get(end);
  if (first !== undefined && first < at) return null;
  scan.runStart.set(end, at);
  if (end - at > MAX_URL) {
    // Stop short of a "[" that may start a Markdown link, and of trailing punctuation such as
    // the "**" closing a bold run.
    const bracket = s.indexOf("[", at + 8);
    return { href: null, length: Math.min(bracket === -1 ? end : bracket, Math.max(at + 8, trimEnd(scan, end))) - at };
  }
  const url = trimUrl(s.slice(at, end));
  const href = /^https?:\/\/[^/?#]/i.test(url) ? safeHref(url) : null;
  return href ? { href, length: url.length } : null;
}

/** `url` without trailing sentence punctuation or a closing bracket that has no opener inside. */
function trimUrl(url: string): string {
  const n = { "(": 0, ")": 0, "[": 0, "]": 0 } as Record<string, number>;
  for (const c of url) if (c in n) n[c]++;
  for (;;) {
    const last = url.at(-1) ?? "";
    const unbalanced = (last === ")" && n["("] < n[")"]) || (last === "]" && n["["] < n["]"]);
    if (!(TRAILING.test(last) || unbalanced)) return url;
    if (last in n) n[last]--;
    url = url.slice(0, -1);
  }
}

/** Where a run ending at `end` ends once trailing sentence punctuation is left off. */
function trimEnd(scan: Scan, end: number): number {
  let e = scan.trims.get(end);
  if (e === undefined) {
    e = end;
    while (e > 0 && TRAILING.test(scan.s[e - 1] ?? "")) e--;
    scan.trims.set(end, e);
  }
  return e;
}

const MAX_URL = 4096;
const TRAILING = /[.,;:!?'*_~]/;
// Typographic quotes, dashes and the ellipsis end a URL: in a real one they'd be percent-encoded.
const URL_STOP = /[\s<>"`“”‘’«»…–—]/;
// Common site endings. Ones that are also file extensions agents name (.app, .sh, .md, .rs, .py,
// .so, .zip) are left out, so "Yoke.app" or "install.sh" stays text.
// .info and .to are left out too: agents write "cfg.info" and "go.to" as code more often than as
// sites. A heuristic, not a guarantee: code such as "Object.is" with no call still links.
export const DOMAIN_ENDINGS = "com|org|net|io|is|ai|dev|co|me|bot|xyz|tech|cloud|biz|us|uk|ca|de|fr|eu|gg|tv|fm|ly|page|site|blog|news|edu|gov";
// An optional port; then no further name characters, no "(" (a call such as Object.is(a, b)), no
// "@" (an email's local part) and no ":digit" (a malformed port is never linked without it).
const DOMAIN = new RegExp(`(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:${DOMAIN_ENDINGS})(?::\\d{1,5})?(?!\\.?[\\p{L}\\p{N}_-]|[(@]|:\\d)`, "iuy");
const DOMAIN_AFTER = /[\p{L}\p{N}.@/_\\-]/u;

// A fence closes on a line of at least as many of its marks, so a longer fence can hold a shorter one.
const FENCE = /^\p{White_Space}*(`{3,}|~{3,})\s*([^\s`]*)/u;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/s;
/** A heading's words, without the marks that may close it (`## Words ##`). Not part of HEADING: there
 *  a line of many spaces takes time in the square of its length. */
function headingWords(rest: string): string {
  const words = rest.trimEnd();
  let end = words.length;
  while (words[end - 1] === "#") end--;
  return end < words.length && /\s/.test(words[end - 1] ?? "") ? words.slice(0, end).trimEnd() : words;
}
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*(\d{1,9})[.)]\s+(.*)$/;
/** A quote line: up to three spaces, `>`, then a space before its words or nothing after it. A
 *  `>` with anything else after it (`>= 5`, a `>>>` prompt) stays text. */
const QUOTE = /^ {0,3}>(?: |$)/;
/** Quotes in quotes past this depth stay as their `>` text. */
const QUOTE_DEPTH = 8;

/**
 * Where `text`'s quote lines are, by offset: each run of consecutive `>` lines outside fenced code
 * (`quote`, line breaks between its lines included, so the run draws as one piece), and each
 * line's `>` marker with the space after it (`marker`).
 */
export function quoteRanges(text: string): { start: number; end: number; kind: "quote" | "marker" }[] {
  const out: { start: number; end: number; kind: "quote" | "marker" }[] = [];
  let fence: string | undefined;
  let start = 0;
  let run: { start: number; end: number } | null = null;
  for (const line of text.split("\n")) {
    const end = start + line.length;
    const marker = !fence && QUOTE.exec(line);
    if (fence) {
      if (closesCodeFence(line, fence)) fence = undefined;
    } else if (!marker) fence = codeFenceMarker(line);
    if (marker) {
      if (run) run.end = end;
      else run = { start, end };
      out.push({ start, end: start + marker[0].length, kind: "marker" });
    } else if (run) {
      out.push({ ...run, kind: "quote" });
      run = null;
    }
    start = end + 1;
  }
  if (run) out.push({ ...run, kind: "quote" });
  return out.sort((a, b) => a.start - b.start || (a.kind === "quote" ? -1 : 1));
}

/** The marker at the start of a fenced code line. */
export function codeFenceMarker(line: string): string | undefined {
  return FENCE.exec(line)?.[1];
}

/** `words` after `prefix`: on the next line when they open with a heading, quote, list item or code fence, which draw only at a line's start. */
export function afterPrefix(prefix: string, words: string): string {
  const first = words.split("\n", 1)[0];
  return [prefix, words].filter(Boolean).join(HEADING.test(first) || QUOTE.test(first) || FENCE.test(first) || listItem(first) ? "\n" : " ");
}

/** `text` with the heading and quote marks that open its lines taken off, for words shown where only a line's own words fit. */
export const withoutLineMarks = (text: string): string => text.replace(/^[ \t]*(?:(?:#{1,6}|>)(?:[ \t]+|$))+/gm, "");

/** `text` as a preview shows it, drawn as plain text: without its heading, quote, bold, italic and code marks. What code holds stays as typed. */
export function previewWords(text: string): string {
  // While the marks go, U+E000 stands in for each line of code, and for itself, so that putting the
  // kept pieces back in order puts each in its own place.
  const kept: string[] = [];
  const keep = (piece: string) => (kept.push(piece), "\ue000");
  let masked = "";
  let at = 0;
  for (const { start, end, kind } of codeRanges(text)) {
    if (kind !== "code") continue;
    masked += text.slice(at, start).replace(/\ue000/g, keep) + text.slice(start, end).replace(/[^\n]+/g, keep);
    at = end;
  }
  masked += text.slice(at).replace(/\ue000/g, keep);
  let next = 0;
  return withoutLineMarks(masked).replace(/(?<![*\\])(\*{1,3})(?![\s*])([^*\n]*[^\s*])\1(?!\*)/g, "$2").replace(/(`+)([^`\n]+)\1/g, "$2")
    .replace(/\ue000/g, () => kept[next++] ?? "");
}

export const closesCodeFence = (line: string, marker: string) => trimSpace(line).startsWith(marker);

/** A stretch of a draft that shows as code once sent: its backticks or fence lines (`tick`), or the code they hold. */
export type CodeRange = { start: number; end: number; kind: "tick" | "code" };

/**
 * Where `text`'s code is, by offset, in order: each fenced block (its fence lines and the lines
 * between, to the end when it never closes) and each inline code span, found in each paragraph the
 * way {@link parseInline} finds them: escapes skipped, a run of backticks closed by the next run of its length.
 */
export function codeRanges(text: string, depth = 0): CodeRange[] {
  const out: CodeRange[] = [];
  const add = (start: number, end: number, kind: CodeRange["kind"]) => {
    if (end > start) out.push({ start, end, kind });
  };
  let fence: string | undefined;
  let para = null as { start: number; end: number; item: boolean } | null;
  const flush = () => {
    if (!para) return;
    const from = para.start;
    for (const c of codeSpans(text.slice(from, para.end))) {
      add(from + c.start, from + c.start + c.ticks, "tick");
      add(from + c.start + c.ticks, from + c.end - c.ticks, "code");
      add(from + c.end - c.ticks, from + c.end, "tick");
    }
    para = null;
  };
  const lines = text.split("\n");
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const end = start + line.length;
    // A block's lines take their line breaks, so the block draws as one piece.
    const withBreak = Math.min(end + 1, text.length);
    if (!fence && depth < QUOTE_DEPTH && QUOTE.test(line)) {
      // A quote's code is found as the sent message finds it, in its words without their markers,
      // and each stretch is then put back where those words sit in the draft.
      flush();
      const parts: { from: number; at: number; length: number }[] = [];
      let inner = "";
      for (; i < lines.length && QUOTE.test(lines[i] ?? ""); i++) {
        const quoted = lines[i] ?? "";
        const marker = QUOTE.exec(quoted)?.[0].length ?? 0;
        if (parts.length) inner += "\n";
        parts.push({ from: inner.length, at: start + marker, length: quoted.length - marker });
        inner += quoted.slice(marker);
        start += quoted.length + 1;
      }
      // `start` is already past the quote: step back one line for the loop's own `i++`, and skip the
      // loop's tail, which would advance `start` again.
      i--;
      for (const r of codeRanges(inner, depth + 1)) {
        for (const [n, part] of parts.entries()) {
          // A part's line break, when another line follows, is drawn with it.
          const to = part.from + part.length + (n < parts.length - 1 ? 1 : 0);
          const from = Math.max(r.start, part.from);
          const until = Math.min(r.end, to);
          if (until > from) add(part.at + from - part.from, part.at + until - part.from, r.kind);
        }
      }
      continue;
    } else if (fence) {
      const closes = closesCodeFence(line, fence);
      add(start, closes ? end : withBreak, closes ? "tick" : "code");
      if (closes) fence = undefined;
    } else if ((fence = codeFenceMarker(line))) {
      flush();
      add(start, withBreak, "tick");
    } else if (!line.trim()) {
      flush();
    } else {
      // The message draws each heading and list item by itself, so no code runs into or out of one.
      // Only an indented line continues an item.
      const heading = HEADING.test(line);
      const item = !!listItem(line);
      if (heading || item || (para?.item && !/^\s/.test(line))) flush();
      para = { start: para?.start ?? start, end, item: item || !!para?.item };
      if (heading) flush();
    }
    start = end + 1;
  }
  flush();
  return out;
}

/** How many backticks the longest run of them in `words` has. */
export function longestTicks(words: string): number {
  let most = 0;
  for (const m of words.matchAll(/`+/g)) most = Math.max(most, m[0].length);
  return most;
}

/**
 * A stretch of a draft the sent message formats, by offset: its markers are its first `open` and
 * last `close` characters. A list item (`ul`, `ol`) runs from its bullet or number to its line's
 * end, a heading from its `#`, a `fence` from its opening line to its closing one. A `table` runs
 * from its header to its last row and has no markers.
 */
export type FormatSpan = { kind: "strong" | "em" | "del" | "code" | "heading" | "ul" | "ol" | "fence" | "table"; start: number; end: number; open: number; close: number };

/**
 * Where `text`'s formatting is, in order, found in each paragraph, list item, table cell and quote
 * the way {@link parseMarkdown} finds it, so a draft can show what its message will.
 */
export function formatSpans(text: string): readonly FormatSpan[] {
  // A key press asks several times about the same draft.
  if (lastSpans?.text === text) return lastSpans.spans;
  const out: FormatSpan[] = [];
  let at = 0;
  const lines = text.split("\n").map((words) => {
    const line = { words, at };
    at += words.length + 1;
    return line;
  });
  blockSpans(lines, 0, out);
  out.sort((a, b) => a.start - b.start || b.end - a.end);
  lastSpans = { text, spans: out };
  return out;
}
let lastSpans: { text: string; spans: readonly FormatSpan[] } | null = null;

/** `text` without the marks around the words its message strikes out, for a preview drawn as plain text. */
export function withoutStrikes(text: string): string {
  if (!text.includes("~~")) return text;
  const marks = formatSpans(text).filter((s) => s.kind === "del")
    .flatMap((s) => [[s.start, s.start + s.open], [s.end - s.close, s.end]]).sort((a, b) => a[0] - b[0]);
  let out = "";
  let at = 0;
  for (const [start, end] of marks) {
    out += text.slice(at, start);
    at = end;
  }
  return out + text.slice(at);
}

type DraftLine = { words: string; at: number };

function blockSpans(lines: DraftLine[], depth: number, out: FormatSpan[]) {
  /** The words being gathered, and where each of their characters is in the draft. */
  let words = "";
  let places: number[] = [];
  let inItem = false;
  const take = (more: string, at: number) => {
    words += more;
    for (let i = 0; i < more.length; i++) places.push(at + i);
  };
  const flush = () => {
    const from = places;
    const add = (kind: FormatSpan["kind"], start: number, end: number, open: number) =>
      out.push({ kind, start: from[start], end: from[end - 1] + 1, open, close: open });
    if (/[*_~]/.test(words)) parseInline(words, undefined, true, add);
    for (const c of codeSpans(words)) add("code", c.start, c.end, c.ticks);
    words = "";
    places = [];
    inItem = false;
  };
  for (let i = 0; i < lines.length; i++) {
    const { words: line, at } = lines[i];
    if (!line.trim()) {
      flush();
      continue;
    }
    if (depth < QUOTE_DEPTH && QUOTE.test(line)) {
      flush();
      const inner: DraftLine[] = [];
      for (; i < lines.length && QUOTE.test(lines[i].words); i++) {
        const marker = QUOTE.exec(lines[i].words)![0].length;
        inner.push({ words: lines[i].words.slice(marker), at: lines[i].at + marker });
      }
      i--;
      blockSpans(inner, depth + 1, out);
      continue;
    }
    const fence = codeFenceMarker(line);
    if (fence) {
      flush();
      let n = i + 1;
      while (n < lines.length && !closesCodeFence(lines[n].words, fence)) n++;
      const last = lines[Math.min(n, lines.length - 1)];
      const end = last.at + last.words.length;
      const open = i + 1 < lines.length ? lines[i + 1].at - at : line.length;
      out.push({ kind: "fence", start: at, end, open, close: n < lines.length ? last.words.length : 0 });
      i = n;
      continue;
    }
    if (startsTable(line, lines[i + 1]?.words)) {
      flush();
      const separator = i + 1;
      for (; i < lines.length && (i <= separator || !endsTable(lines[i].words)); i++) {
        for (const cell of lines[i].words.matchAll(/(?:\\.|[^|\\])+/g)) {
          take(cell[0], lines[i].at + cell.index);
          flush();
        }
      }
      i--;
      out.push({ kind: "table", start: at, end: lines[i].at + lines[i].words.length, open: 0, close: 0 });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      const inner = headingWords(heading[2] ?? "");
      const start = line.search(/#/);
      const open = /^#+\s+/.exec(line.slice(start))![0].length;
      if (inner) out.push({ kind: "heading", start: at + start, end: at + line.length, open, close: line.length - start - open - inner.length });
      take(inner, at + start + open);
      flush();
      continue;
    }
    const item = listItem(line);
    if (item) {
      flush();
      const start = line.search(/\S/);
      const open = /^\S+\s+/.exec(line.slice(start))?.[0].length ?? line.length - start;
      out.push({ kind: item.kind, start: at + start, end: at + line.length, open, close: 0 });
      take(line.slice(start + open).trimEnd(), at + start + open);
      inItem = true;
      continue;
    }
    if (inItem && /^\s/.test(line)) {
      // The line break stands for the space the item joins its lines with.
      take(" ", at - 1);
      take(line.trim(), at + line.search(/\S/));
      continue;
    }
    if (inItem) flush();
    if (words) take("\n", at - 1);
    take(line, at);
  }
  flush();
}

/** The inline code in one paragraph, its backticks included, as {@link parseInline} finds it. */
function codeSpans(s: string): { start: number; end: number; ticks: number }[] {
  const out: { start: number; end: number; ticks: number }[] = [];
  if (!s.includes("`")) return out;
  const scan = newScan(s);
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\\" && PUNCT.test(s[i + 1] ?? "")) {
      i += 2;
      continue;
    }
    if (s[i] !== "`") {
      i++;
      continue;
    }
    let ticks = 1;
    while (s[i + ticks] === "`") ticks++;
    const end = codeEnd(scan, i, ticks);
    if (end !== -1) out.push({ start: i, end, ticks });
    i = end === -1 ? i + ticks : end;
  }
  return out;
}

type Item = { kind: "ul" | "ol"; start: number; text: string };

function listItem(line: string): Item | null {
  const b = BULLET.exec(line);
  if (b) return { kind: "ul", start: 1, text: b[1] ?? "" };
  const n = NUMBERED.exec(line);
  if (n) return { kind: "ol", start: Number(n[1]), text: n[2] ?? "" };
  return null;
}

// Parsed trees have no DOM or viewer state, so a redraw can reuse them.
const parsed = new Map<string, Block[]>();

export function parseMarkdown(src: string, owner?: object): Block[] {
  // Expensive chat parses live with their source event. Other messages cannot evict them, and
  // readOnce forgets them with that event, keeping only a few versions of edited words.
  if (owner && src.length >= 32 * 1024) return readOnce(owner, src, "markdown", text => parseBlocks(text, 0));
  const hit = parsed.get(src);
  if (hit) return hit;
  if (parsed.size > 500) parsed.clear();
  const blocks = parseBlocks(src, 0);
  parsed.set(src, blocks);
  return blocks;
}

type ImageLine = { alt: string; src: string; length: number } | { missing: true };

/** A standalone picture or image-only text that needs a short notice; null for ordinary prose. */
export function readImageLine(line: string): ImageLine | null {
  const clean = trimSpace(line);
  const marked = /^!\[([^\]\n]*)\]\((data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}|yoke-image:[A-Za-z0-9]+\.\d+\.\d+\.(\d+)(?:\.\d+\.\d+)?)\)$/.exec(clean);
  if (marked) return { alt: marked[1], src: marked[2], length: marked[3] ? Number(marked[3]) : marked[2].length };
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(clean)) return { alt: "", src: clean, length: clean.length };
  return /^data:image\/\S*$/i.test(clean) || /^!\[[^\]\n]*\]\(data:image\/[^)\s]*\)?$/i.test(clean) ? { missing: true } : null;
}

function parseBlocks(src: string, depth: number): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: { kind: "ul" | "ol"; start: number; items: string[] } | null = null;

  const flushPara = () => {
    if (para.length) blocks.push({ kind: "p", inline: parseInline(para.join("\n")) });
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    const items = list.items.map((t) => parseInline(t));
    blocks.push(list.kind === "ul" ? { kind: "ul", items } : { kind: "ol", start: list.start, items });
    list = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      flushPara();
      if (list) {
        // A blank line between items of the same list doesn't end it.
        let n = i + 1;
        while (n < lines.length && !(lines[n] ?? "").trim()) n++;
        const next = lines[n];
        if (!(next !== undefined && listItem(next)?.kind === list.kind)) flushList();
      }
      continue;
    }
    // A quote runs over consecutive `>` lines; the line after it, without one, is the person's own.
    if (depth < QUOTE_DEPTH && QUOTE.test(line)) {
      flushPara();
      flushList();
      const inner: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i] ?? ""); i++) inner.push((lines[i] ?? "").replace(QUOTE, ""));
      i--;
      blocks.push({ kind: "quote", blocks: parseBlocks(inner.join("\n"), depth + 1) });
      continue;
    }
    // A host's thread names its images by reference (chatImages.ts), with their data URL's length.
    const image = readImageLine(line);
    if (image) {
      flushPara();
      flushList();
      if ("missing" in image) {
        blocks.push({ kind: "p", inline: [{ kind: "text", text: "This image can't be shown." }] });
        continue;
      }
      // A quoted message's pictures aren't this message's own: they show by name, and only the
      // message's own top-level images are counted, numbered and offered as media.
      if (depth > 0) {
        blocks.push({ kind: "p", inline: [{ kind: "text", text: image.alt ? `Picture: ${image.alt}` : "Picture" }] });
        continue;
      }
      blocks.push(image.length <= 6 * 1024 * 1024
        ? { kind: "image", alt: image.alt, src: image.src }
        : { kind: "p", inline: [{ kind: "text", text: "Image too large to display." }] });
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      flushPara();
      flushList();
      const marker = fence[1] ?? "```";
      const body: string[] = [];
      for (i++; i < lines.length && !closesCodeFence(lines[i] ?? "", marker); i++) body.push(lines[i] ?? "");
      // In a quote, code is only code: a pasted text or a page preview there isn't this message's.
      const lang = depth > 0 ? "" : fence[2] ?? "";
      blocks.push({ kind: "code", text: body.join("\n"), ...(lang ? { lang } : {}) });
      continue;
    }
    const header = tableCells(line);
    const separator = tableCells(lines[i + 1] ?? "");
    if (startsTable(line, lines[i + 1])) {
      flushPara();
      flushList();
      const align = separator.map(c => c.startsWith(":") ? c.endsWith(":") ? "center" as const : "left" as const : c.endsWith(":") ? "right" as const : null);
      const rows: Inline[][][] = [];
      i += 2;
      for (; i < lines.length && !endsTable(lines[i]); i++) {
        const cells = tableCells(lines[i]);
        rows.push(header.map((_, n) => parseInline(cells[n] ?? "")));
      }
      i--;
      blocks.push({ kind: "table", align, header: header.map(c => parseInline(c)), rows });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flushPara();
      flushList();
      blocks.push({ kind: "heading", level: (heading[1] ?? "#").length, inline: parseInline(headingWords(heading[2] ?? "")) });
      continue;
    }
    const item = listItem(line);
    if (item) {
      flushPara();
      if (list && list.kind !== item.kind) flushList();
      list ??= { kind: item.kind, start: item.start, items: [] };
      list.items.push(item.text.trim());
      continue;
    }
    if (list && /^\s/.test(line)) {
      // An indented line continues the item above it.
      list.items[list.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return blocks;
}

/** Whether `line`, with `next` under it, is a table's header. */
function startsTable(line: string, next: string | undefined): boolean {
  if (!line.includes("|") || listItem(line)) return false;
  const separator = tableCells(next ?? "");
  return separator.length > 0 && tableCells(line).length === separator.length && separator.every((c) => /^:?-{3,}:?$/.test(c));
}

/** Whether `line` ends the table above it. */
const endsTable = (line: string) => !line.trim() || FENCE.test(line) || HEADING.test(line) || !!listItem(line);

/** Split on unescaped pipes; escaped pipes stay inside their cell, including code spans. */
function tableCells(line: string): string[] {
  const source = line.trim();
  const cells: string[] = [];
  let cell = "";
  let endedOnPipe = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    endedOnPipe = false;
    if (c === "\\" && source[i + 1] === "|") { cell += "|"; i++; }
    else if (c === "\\" && source[i + 1] === "\\") { cell += "\\\\"; i++; }
    else if (c === "|") { cells.push(cell.trim()); cell = ""; endedOnPipe = true; }
    else cell += c;
  }
  cells.push(cell.trim());
  if (source.startsWith("|")) cells.shift();
  if (endedOnPipe) cells.pop();
  return cells;
}

const PUNCT = /[!-/:-@[-`{-~]/;
const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** A link's `(destination "title")`, matched at the `(` right after its label's `]`. */
const DEST = /\(\s*([^\s()]+(?:\([^\s()]*\)[^\s()]*)*)(?:\s+"[^"]*")?\s*\)/y;

/** Where a link goes: a web address, or a document in the project's folder. */
type Dest = { href: string } | { path: string };
type Link = { length: number; label: string; to: Dest };

/**
 * One run of inline text and what has been worked out about it by position, so repeated
 * closer scans look at each `[` and each backtick run once.
 */
interface Scan {
  s: string;
  /** Destinations by the index of the `]` before them: every `[` sharing a `]` shares one match. */
  dests: Map<number, { end: number; to: Dest } | null>;
  links: Map<number, Link>;
  codes: Map<number, number>;
  /** For each position, the index of the next `]` that comes before the next newline, or -1. */
  bracket: Int32Array;
  /** For each position, where the run of characters a URL may hold ends. */
  urlEnd: Int32Array;
  urls: Map<number, Bare>;
  trims: Map<number, number>;
  /** The first URL start looked at in each run, by the run's end. */
  runStart: Map<number, number>;
}

function newScan(s: string): Scan {
  const bracket = new Int32Array(s.length + 1).fill(-1);
  for (let i = s.length - 1; i >= 0; i--) {
    const c = s[i];
    bracket[i] = c === "]" ? i : c === "\n" ? -1 : (bracket[i + 1] ?? -1);
  }
  const urlEnd = new Int32Array(s.length + 1).fill(s.length);
  for (let i = s.length - 1; i >= 0; i--) urlEnd[i] = URL_STOP.test(s[i] ?? "") ? i : (urlEnd[i + 1] ?? s.length);
  return { s, dests: new Map(), links: new Map(), codes: new Map(), bracket, urlEnd, urls: new Map(), trims: new Map(), runStart: new Map() };
}

function destination(dest: string): Dest | null {
  const href = safeHref(dest);
  if (href) return { href };
  const path = docPath(dest);
  return path ? { path } : null;
}

/**
 * A safe link starting at the `[` at `at`, or null. A label can't contain `]`, so it ends at the
 * first `]` on the line; the destination is matched once per `]`.
 */
function linkAt(scan: Scan, at: number): Link | null {
  const b = scan.bracket[at] ?? -1;
  if (b <= at + 1 || scan.s[b + 1] !== "(") return null;
  let dest = scan.dests.get(b);
  if (dest === undefined) {
    DEST.lastIndex = b + 1;
    const m = DEST.exec(scan.s);
    const to = m ? destination(m[1] ?? "") : null;
    dest = m && to ? { end: b + 1 + m[0].length, to } : null;
    scan.dests.set(b, dest);
  }
  // A picture named by its path isn't drawn, and stays as written.
  if (!dest || ("path" in dest.to && scan.s[at - 1] === "!")) return null;
  let link = scan.links.get(at);
  if (!link) {
    link = { length: dest.end - at, label: scan.s.slice(at + 1, b), to: dest.to };
    scan.links.set(at, link);
  }
  return link;
}

/** Where the backtick run of length `n` at `at` closes: the index just past the closer, or -1. */
function codeEnd(scan: Scan, at: number, n: number): number {
  let end = scan.codes.get(at);
  if (end === undefined) {
    const m = new RegExp(`(?<!\`)\`{${n}}(?!\`)`).exec(scan.s.slice(at + n));
    end = m ? at + n + m.index + n : -1;
    scan.codes.set(at, end);
  }
  return end;
}

/**
 * Where emphasis whose content starts at `start` closes with `delim`, or -1. One forward pass:
 * escapes, code spans and links are skipped, and markers of the same kind inside must pair up
 * ("**b *c***" closes on the last two; a single marker never closes on half of a double one).
 */
function closer(scan: Scan, start: number, delim: string): number {
  const s = scan.s;
  const ch = delim[0] ?? "*";
  let inner = 0;
  for (let j = start; j < s.length; j++) {
    const c = s[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "`") {
      let n = 1;
      while (s[j + n] === "`") n++;
      const end = codeEnd(scan, j, n);
      j = (end === -1 ? j + n : end) - 1;
      continue;
    }
    if (c === "[") {
      const link = linkAt(scan, j);
      if (link) j += link.length - 1;
      continue;
    }
    const bare = mayStartBare(s, j) ? bareUrlAt(scan, j) : null;
    if (bare) {
      j += bare.length - 1;
      continue;
    }
    if (c !== ch) continue;
    const closes =
      j > start &&
      s.startsWith(delim, j) &&
      !isSpace(s[j - 1]) &&
      !(ch === "_" && isWord(s[j + delim.length])) &&
      (ch === "~" || inner % 2 === 0) &&
      !(delim.length === 1 && s[j + 1] === ch);
    if (closes) return j;
    inner++;
  }
  return -1;
}

// Each opener that never closes scans to the end of the text; past this many in one run of
// text, further openers of that kind are taken literally, which keeps pathological input linear.
const MAX_FAILED_OPENERS = 200;

/** Told where a format was found: its offsets in the text, its markers included, and their length. */
type Found = (kind: "strong" | "em" | "del", start: number, end: number, marker: number) => void;

/** `failed` is shared with nested calls, so nesting can't multiply the budget. `found` hears of each
 *  bold, italic and struck run, at its place in the text `s` starts at `base` of. */
export function parseInline(s: string, failed = new Map<string, number>(), autolink = true, found?: Found, base = 0): Inline[] {
  const out: Inline[] = [];
  const scan = newScan(s);
  let buf = "";
  const flush = () => {
    if (buf) out.push({ kind: "text", text: buf });
    buf = "";
  };

  let i = 0;
  while (i < s.length) {
    const c = s[i] ?? "";
    if (c === "\\" && PUNCT.test(s[i + 1] ?? "")) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    if (c === "`") {
      let n = 1;
      while (s[i + n] === "`") n++;
      const end = codeEnd(scan, i, n);
      if (end !== -1) {
        flush();
        let code = s.slice(i + n, end - n);
        if (code.length > 1 && code.startsWith(" ") && code.endsWith(" ")) code = code.slice(1, -1);
        out.push({ kind: "code", text: code });
        i = end;
      } else {
        buf += "`".repeat(n);
        i += n;
      }
      continue;
    }
    if (c === "[") {
      const link = linkAt(scan, i);
      if (link) {
        flush();
        // A link's label never holds another link.
        const children = parseInline(link.label, failed, false, found, base + i + 1);
        out.push("href" in link.to ? { kind: "link", href: link.to.href, children } : { kind: "doc", path: link.to.path, children });
        i += link.length;
        continue;
      }
    }
    const bare = autolink && mayStartBare(s, i) ? bareUrlAt(scan, i) : null;
    if (bare) {
      const run = s.slice(i, i + bare.length);
      if (bare.href) {
        flush();
        out.push({ kind: "link", href: bare.href, children: [{ kind: "text", text: run }] });
      } else buf += run;
      i += bare.length;
      continue;
    }
    // One tilde is a word's own (~/Projects, ~5), and three or more are no marker.
    if (c === "~" && (s[i + 1] !== "~" || s[i + 2] === "~")) {
      const run = /^~+/.exec(s.slice(i))![0];
      buf += run;
      i += run.length;
      continue;
    }
    if (c === "*" || c === "_" || c === "~") {
      const delim = s[i + 1] === c ? c + c : c;
      const opens =
        !isSpace(s[i + delim.length]) && !(c === "_" && isWord(s[i - 1])) && (failed.get(delim) ?? 0) < MAX_FAILED_OPENERS;
      const j = opens ? closer(scan, i + delim.length, delim) : -1;
      if (opens && j === -1) failed.set(delim, (failed.get(delim) ?? 0) + 1);
      if (j > i + delim.length) {
        flush();
        const kind = c === "~" ? "del" : delim.length === 2 ? "strong" : "em";
        found?.(kind, base + i, base + j + delim.length, delim.length);
        out.push({ kind, children: parseInline(s.slice(i + delim.length, j), failed, autolink, found, base + i + delim.length) });
        i = j + delim.length;
      } else {
        buf += delim;
        i += delim.length;
      }
      continue;
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}
