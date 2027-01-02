// Rich text pasted into the message box, as the Markdown the box and the chat show it in. The
// clipboard's HTML never becomes a document: it is read here into plain objects, and only words,
// known formats and web links are taken from them. Browsers and editors write that HTML out from a
// page they already parsed, so its tags are closed and its characters mostly themselves.
import { codeRanges, formatSpans, longestTicks, safeHref } from "./markdown";

const DROP = new Set(["SCRIPT", "STYLE", "TITLE", "HEAD", "META", "SVG", "TEMPLATE", "IFRAME", "OBJECT", "NOSCRIPT", "IMG"]);
const BLOCK = new Set(["P", "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "NAV", "FIGURE", "TABLE", "DL", "DT", "DD", "FORM", "DETAILS", "SUMMARY"]);

/** A run of words, or an element with its attributes and what it holds. */
type Piece = string | Tag;
type Tag = { name: string; attrs: Map<string, string>; inside: Piece[] };

const VOID = new Set(["AREA", "BASE", "BR", "COL", "EMBED", "HR", "IMG", "INPUT", "LINK", "META", "SOURCE", "TRACK", "WBR"]);
/** Elements whose contents are not markup, nor words on the page. */
const RAW = new Set(["SCRIPT", "STYLE", "TITLE", "NOSCRIPT", "TEXTAREA", "IFRAME"]);
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", mdash: "—", ndash: "–", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•", middot: "·", copy: "©", reg: "®", trade: "™" };

/** Where a format starts and ends while the words are put together, before its markers are chosen. */
const LOOKS = [
  { kind: "strong", open: "\ue000", close: "\ue001", markers: ["**", "__"] },
  { kind: "em", open: "\ue002", close: "\ue003", markers: ["*", "_"] },
  { kind: "del", open: "\ue004", close: "\ue005", markers: ["~~"] },
] as const;
type Look = (typeof LOOKS)[number];
const [STRONG, EM, DEL] = LOOKS;
const HELD = /[\ue000-\ue005]/g;

const unescape = (words: string) => words.replace(HELD, "").replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,6}));/gi, (all, dec, hex, name) => {
  if (name) return NAMED[name] ?? all;
  const code = dec ? Number(dec) : parseInt(hex, 16);
  return code > 0 && code <= 0x10ffff && !(code >= 0xe000 && code <= 0xe005) ? String.fromCodePoint(code) : all;
});

const TAG = /<(\/?)([a-z][a-z0-9:-]{0,40})/iy;
// Each length is bounded, so words that only start like an attribute are passed in one look.
const ATTR = /([^\s=/"']{1,40})(?:\s{0,8}=\s{0,8}(?:"([^"]*)"|'([^']*)'|([^\s"']{1,4096})))?/g;

/** Where the tag whose name ends at `at` closes, past the quoted `>`s: -1 when it never does, or null
 *  when a `<` comes first, so it was no tag. */
function tagEnd(html: string, at: number): number | null {
  for (let i = at; i < html.length; i++) {
    const c = html[i];
    if (c === ">") return i;
    if (c === "<") return null;
    if (c === '"' || c === "'") {
      i = html.indexOf(c, i + 1);
      if (i === -1) return -1;
    }
  }
  return -1;
}

/** Tags nested past this are read as part of the one they are in. */
const DEEPEST = 200;

/** `html` as pieces. A `<` that starts no tag is a word's own. A picture is its `alt` where `plain`,
 *  the same copy as plain words, has it: that is how chats and mail draw an emoji. */
function parse(html: string, plain = ""): Tag {
  const root: Tag = { name: "BODY", attrs: new Map(), inside: [] };
  const open = [root];
  // Only A to Z: another letter can grow in lower case (İ), and places here are places in `html`.
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  const add = (words: string) => words && open[open.length - 1].inside.push(unescape(words));
  for (let at = 0; at < html.length; ) {
    const next = html.indexOf("<", at);
    add(html.slice(at, next === -1 ? html.length : next));
    if (next === -1) break;
    if (/[!?]/.test(html[next + 1] ?? "")) {
      const comment = html.startsWith("<!--", next);
      const end = html.indexOf(comment ? "-->" : ">", next);
      if (end === -1) break;
      at = end + (comment ? 3 : 1);
      continue;
    }
    TAG.lastIndex = next;
    const m = TAG.exec(html);
    const end = m && tagEnd(html, TAG.lastIndex);
    // A tag that never closes was cut off: nothing after it can be told from its attributes.
    if (end === -1) break;
    if (!m || end === null) {
      add("<");
      at = next + 1;
      continue;
    }
    const inTag = html.slice(TAG.lastIndex, end);
    at = end + 1;
    const name = m[2].toUpperCase();
    if (m[1]) {
      const n = open.map((t) => t.name).lastIndexOf(name);
      if (n > 0) open.length = n;
      continue;
    }
    const tag: Tag = { name, attrs: new Map([...inTag.matchAll(ATTR)].map((a) => [a[1].toLowerCase(), unescape(a[2] ?? a[3] ?? a[4] ?? "")])), inside: [] };
    const alt = name === "IMG" ? (tag.attrs.get("alt") ?? "").trim() : "";
    if (alt && /^:[\w+-]+:$|\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(alt) && plain.includes(alt)) open[open.length - 1].inside.push(alt);
    else open[open.length - 1].inside.push(tag);
    if (RAW.has(name)) {
      const end = lower.indexOf(`</${name.toLowerCase()}`, at);
      at = end === -1 ? html.length : end;
    } else if (!VOID.has(name) && !inTag.endsWith("/") && open.length < DEEPEST) open.push(tag);
  }
  // A whole page, as some apps copy, holds its words in its body.
  const page = root.inside.find((p): p is Tag => typeof p !== "string" && p.name === "HTML");
  return page?.inside.find((p): p is Tag => typeof p !== "string" && p.name === "BODY") ?? page ?? root;
}

const tagsIn = (t: Tag) => t.inside.filter((p): p is Tag => typeof p !== "string");
/** All the words in `t`, as they are written. */
const wordsIn = (t: Tag): string => t.inside.map((p) => (typeof p === "string" ? p : p.name === "BR" ? "\n" : DROP.has(p.name) ? "" : wordsIn(p))).join("");
/** One property of `t`'s inline style, in lower case, or "". */
const styleOf = (t: Tag, property: string) =>
  (t.attrs.get("style") ?? "").split(";").map((d) => d.split(":")).filter(([k]) => k.trim().toLowerCase() === property).pop()?.slice(1).join(":").replace("!important", "").trim().toLowerCase() ?? "";

/** The formats one element adds to its words. A style wins over the tag: a Google Docs copy is one
 *  `<b>` whose style says it isn't bold. */
function looksOf(e: Tag): Look[] {
  const weight = styleOf(e, "font-weight");
  const bold = weight ? weight === "bold" || weight === "bolder" || Number(weight) >= 600 : /^(B|STRONG)$/.test(e.name);
  const slant = styleOf(e, "font-style");
  const italic = slant ? slant === "italic" || slant.startsWith("oblique") : /^(I|EM|CITE)$/.test(e.name);
  const line = `${styleOf(e, "text-decoration")} ${styleOf(e, "text-decoration-line")}`;
  const struck = /line-through/.test(line) || /^(S|DEL|STRIKE)$/.test(e.name);
  return [...(bold ? [STRONG] : []), ...(italic ? [EM] : []), ...(struck ? [DEL] : [])];
}

/** `words` in `look`, on each of its lines, its outer spaces outside it. */
const wrap = (words: string, look: Look) =>
  words.split("\n").map((l) => l.replace(/^(\s*)(.*?)(\s*)$/, (_, a, w, b) => (w ? `${a}${look.open}${w}${look.close}${b}` : a + b))).join("\n");

function codeSpan(words: string): string {
  const w = words.replace(/\s+/g, " ").trim();
  if (!w) return "";
  const longest = longestTicks(w);
  const mark = "`".repeat(longest + 1);
  return longest ? `${mark} ${w} ${mark}` : `${mark}${w}${mark}`;
}

/** Whether `t`'s own line breaks show, as its style or the one around it (`were`) says. */
function keepsBreaks(t: Tag, were: boolean): boolean {
  const said = `${styleOf(t, "white-space")} ${styleOf(t, "white-space-collapse")}`.trim();
  return said ? /^(?:pre|break-spaces)/.test(said) : were;
}

/** What `node` holds as Markdown. A line break stands as "\n" and a new block as "\n\n". `breaks`:
 *  its words' own line breaks show, as in a chat's messages. */
function read(node: Tag, on: readonly Look[], depth: number, broken = false): string {
  const breaks = keepsBreaks(node, broken);
  let out = "";
  for (const e of node.inside) {
    if (typeof e === "string") {
      out += e.replace(/\r\n?/g, "\n").replace(breaks ? /[^\S\n]+/g : /\s+/g, " ");
      continue;
    }
    const tag = e.name;
    if (DROP.has(tag)) continue;
    if (tag === "BR") out += "\n";
    else if (tag === "INPUT") out += e.attrs.get("type") === "checkbox" ? (e.attrs.has("checked") ? "[x]" : "[ ]") : "";
    else if (tag === "PRE") {
      const words = withoutEnd(wordsIn(e).replace(/\r\n?/g, "\n"), "\n");
      const mark = "`".repeat(Math.max(2, longestTicks(words)) + 1);
      if (words.trim()) out += `\n\n${mark}\n${words}\n${mark}\n\n`;
    } else if (/^(CODE|KBD|SAMP|TT)$/.test(tag)) out += codeSpan(wordsIn(e));
    else if (/^H[1-6]$/.test(tag)) {
      // A heading is bold already.
      const words = tidy(read(e, [...on, STRONG], depth, breaks)).replace(/\s*\n\s*/g, " ");
      if (words) out += `\n\n${"#".repeat(Number(tag[1]))} ${words}\n\n`;
    } else if (tag === "UL" || tag === "OL") out += `${depth ? "\n" : "\n\n"}${list(e, on, depth, breaks)}${depth ? "\n" : "\n\n"}`;
    else if (tag === "BLOCKQUOTE") {
      const words = tidy(read(e, on, depth, breaks));
      if (words) out += `\n\n${words.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n")}\n\n`;
    } else if (tag === "TR") out += `\n${tagsIn(e).map((cell) => tidy(read(cell, on, depth, breaks)).replace(/\s*\n\s*/g, " ")).join(" | ")}\n`;
    else {
      const looks = looksOf(e).filter((l) => !on.includes(l));
      let words = read(e, [...on, ...looks], depth, breaks);
      const href = tag === "A" ? safeHref(e.attrs.get("href") ?? "") : null;
      const label = words.trim();
      // An address written as itself is a link already, and a label can't hold a bracket or a line break.
      if (href && label && !/[[\]\n]/.test(label) && !/[()\s]/.test(href) && !sameAddress(label, href)) words = words.replace(label, () => `[${label}](${href})`);
      // Around blocks a marker would sit on a line of its own, or in front of a list's bullet.
      if (!/\n\n|^\s*(?:[-*+]|\d+\.|#+|>)\s/m.test(words)) for (const l of looks.reverse()) words = wrap(words, l);
      out += BLOCK.has(tag) ? `\n\n${words}\n\n` : words;
    }
  }
  return out;
}

const sameAddress = (label: string, href: string) => [href, href.replace(/\/$/, "")].some((h) => h === label || h.replace(/^https?:\/\//, "") === label);

function list(e: Tag, on: readonly Look[], depth: number, broken: boolean): string {
  const breaks = keepsBreaks(e, broken);
  const numbered = e.name === "OL";
  let n = Number(e.attrs.get("start") ?? 1) || 1;
  const rows: string[] = [];
  for (const li of tagsIn(e)) {
    const tag = li.name;
    // Some editors put a nested list beside its item, not in it.
    if (tag === "UL" || tag === "OL") rows.push(list(li, on, depth + 1, breaks));
    if (tag !== "LI") continue;
    const words = tidy(read(li, on, depth + 1, breaks));
    if (!words) continue;
    const indent = "  ".repeat(depth);
    const marker = `${indent}${numbered ? `${n++}.` : "-"} `;
    let fence = "";
    let first = true;
    for (const l of words.split("\n")) {
      const mark = /^`{3,}$/.exec(l)?.[0];
      // A code block draws only from a line's start, and its own lines stay as they are.
      if (fence || mark) {
        rows.push(l);
        fence = !fence ? mark! : mark === fence ? "" : fence;
      } else if (l) rows.push(first ? marker + l : /^\s/.test(l) ? l : `${indent}  ${l}`);
      else continue;
      first = false;
    }
  }
  return rows.join("\n");
}

/** Lines without the spaces a page's layout left at their ends, and at most one blank line together. */
function tidy(words: string): string {
  let fence = "";
  const lines: string[] = [];
  for (const l of words.split("\n")) {
    const mark = /^`{3,}$/.exec(l)?.[0];
    if (fence) {
      lines.push(l);
      if (mark === fence) fence = "";
      continue;
    }
    if (mark) fence = mark;
    // Only a nested list's lines start with more than one space: a page's own run to one.
    const line = /^ {2}/.test(l) ? l.trimEnd() : l.trim();
    if (line || lines[lines.length - 1]) lines.push(line);
  }
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join("\n");
}

/** `words` without the characters of `ends` it finishes with. */
function withoutEnd(words: string, ends: string): string {
  let n = words.length;
  while (n && ends.includes(words[n - 1])) n--;
  return words.slice(0, n);
}

/** `words` with Markdown's markers where each look starts and ends. Beside other markers, or a `*` of
 *  the words' own, one kind can read as part of them: then the next is tried, and where none formats
 *  the words, they go in without, since a marker would show. */
function marked(words: string): string {
  // Words in one look that a page holds in two pieces are one run.
  for (let was = ""; was !== words; ) {
    was = words;
    for (const l of LOOKS) words = words.replaceAll(l.close + l.open, "");
  }
  const bits = words.split(/([\ue000-\ue005])/);
  const looks: { look: Look; line: number; pick: number; start: number; end: number }[] = [];
  /** For each bit that is a look's start or end, which look. */
  const of = new Map<number, number>();
  const open = new Map<Look, number>();
  let line = 0;
  bits.forEach((b, i) => {
    const look = i % 2 ? LOOKS.find((l) => l.open === b || l.close === b)! : null;
    if (!look) line += b.split("\n").length - 1;
    else if (b === look.open) {
      open.set(look, looks.length);
      of.set(i, looks.push({ look, line, pick: 0, start: 0, end: 0 }) - 1);
    } else of.set(i, open.get(look)!);
  });
  for (let round = 0; ; round++) {
    let now = "";
    bits.forEach((b, i) => {
      const l = looks[of.get(i) ?? -1];
      if (!l) return void (now += b);
      const start = now.length;
      now += l.look.markers[l.pick] ?? "";
      if (b === l.look.open) l.start = start;
      else l.end = now.length;
    });
    const drawn = new Set(formatSpans(now).map((s) => `${s.kind} ${s.start} ${s.end}`));
    const bad = looks.filter((l) => l.pick < l.look.markers.length && !drawn.has(`${l.look.kind} ${l.start} ${l.end}`));
    if (!bad.length) return now;
    // One on each line at a time, the outermost first: the others may be right once it is. A long
    // line has too many for that, so later every one that isn't inside another goes on together.
    let line = -1;
    let end = 0;
    for (const l of round < 20 ? bad : looks) {
      if (round >= 20) l.pick = l.look.markers.length;
      else if (round < 12 ? l.line !== line : l.start >= end) l.pick++;
      line = l.line;
      end = Math.max(end, l.end);
    }
  }
}

/** `plain`: the same copy as plain words, where there is one. */
export function htmlToMarkdown(html: string, plain = ""): string {
  return marked(tidy(read(parse(html, plain), [], 0)));
}

/** Whether a paste's own words are Markdown already, as copied from a file or an agent's reply. */
const isMarkdown = (words: string) => formatSpans(words).some((s) => s.kind !== "ul" && s.kind !== "ol");

/** What a paste into `draft` at `at` puts in: the clipboard's plain words, or, where its rich text
 *  says more than they do, that as Markdown. */
export function pastedWords(plain: string, html: string, draft: string, at: number): string {
  if (!html || !plain.trim() || isMarkdown(plain) || codeRanges(draft).some((r) => r.kind === "code" && r.start <= at && at <= r.end || r.kind === "tick" && r.start < at && at < r.end)) return plain;
  // A code editor's copy is its colours on one block of code: the words are what was copied.
  const body = parse(html);
  const tags = tagsIn(body).filter((t) => !DROP.has(t.name));
  const only = tags.length === 1 && body.inside.every((p) => typeof p !== "string" || !p.trim()) ? tags[0] : null;
  if (only && (only.name === "PRE" || styleOf(only, "white-space").startsWith("pre") && /mono|menlo|consolas|courier/.test(styleOf(only, "font-family")))) return plain;
  const words = htmlToMarkdown(html, plain);
  const says = formatSpans(words).length > 0 || /\]\(https?:/.test(words) || /^> /m.test(words);
  // Nothing that was copied goes missing, however its HTML was written. Addresses are looked
  // for apart: the plain words may leave a link's out.
  return says && count(words) >= count(plain) && addresses(plain).every((a) => words.includes(a)) ? words : plain;
}

const ADDRESS = /https?:\/\/[^\s<>()]+/gi;
/** The web addresses in `words`, without the punctuation after them. */
const addresses = (words: string) => (words.match(ADDRESS) ?? []).map((a) => withoutEnd(a, "/.,;:!?'\""));
/** How many letters, digits and emoji `words` has, its addresses aside. */
const count = (words: string) => words.replace(ADDRESS, "").match(/[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/gu)?.length ?? 0;

const STARTS_LINE = /^\s*(?:#{1,6}\s|[-*+]\s|\d{1,9}[.)]\s|>|`{3})/;

/** Pasted Markdown with the line breaks it needs in `draft` from `start` to `end`: a heading, list,
 *  quote or code block only draws from a line's start, and would take in the words after it. */
export function pastedAt(words: string, draft: string, start: number, end: number): string {
  const lines = words.split("\n");
  const before = draft.slice(draft.lastIndexOf("\n", start - 1) + 1, start);
  const after = draft.slice(end).split("\n", 1)[0];
  return `${before.trim() && STARTS_LINE.test(lines[0]) ? "\n" : ""}${words}${after.trim() && STARTS_LINE.test(lines[lines.length - 1]) ? "\n" : ""}`;
}
