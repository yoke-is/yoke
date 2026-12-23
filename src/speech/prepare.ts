// Turns a rendered reply into text a voice can read, one paragraph at a time, and keeps a map
// from every spoken character back to the page so a voice's word reports can highlight the
// words on screen. Pure DOM reading: nothing here plays sound or calls the backend.
//
// Offsets are UTF-16 code units, the unit both JavaScript strings and macOS speech
// (NSRange) count in, so a range a voice reports can be used as is.

import { DOMAIN_ENDINGS } from "../markdown";
import { redactSecrets } from "../secretRedaction";

/** A position in the reply's DOM: a text node and an offset in it. */
export type DomPoint = { node: Text; offset: number };

/** Spoken text [start, end) of a paragraph and where it came from. `exact` pieces are the page's
 *  own characters one for one (from.offset + i - start); the others are words the speech text
 *  puts in place of something ("code omitted", "link to github.com") and stand for all of
 *  from..to. Characters in no piece (separators added between list items) map to nothing. */
export type Piece = { start: number; end: number; from: DomPoint; to: DomPoint; exact: boolean };

export type SpokenParagraph = { text: string; pieces: Piece[]; naturalText?: string };

/** The most characters in one paragraph; longer ones are split at sentence ends. */
export const MAX_PARAGRAPH = 800;

type Stand = { from: DomPoint; to: DomPoint };
type Source = DomPoint | Stand | null;
type Block = { text: string; src: Source[] };

const PARAGRAPH = new Set(["P", "UL", "OL", "PRE", "TABLE", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "DIV"]);
const SKIP = new Set(["IMG", "SVG", "svg", "SCRIPT", "STYLE", "TEMPLATE", "VIDEO", "AUDIO", "CANVAS", "IFRAME"]);
const LABEL = String.raw`[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.`;
const PORT = String.raw`(?::\d{1,5})?`;
// A host as chat links one (a domain with a common site ending, so "README.md" and "Node.js"
// stay words), or localhost or an IPv4 address, with an optional port.
const HOST = String.raw`(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|(?:${LABEL})+(?:${DOMAIN_ENDINGS}))${PORT}`;
// Before a path or query, hosting addresses too: a name with two or more dots
// (myapp.vercel.app/reset) or a common hosting ending (notion.so/page). Only before a real path
// ("/" and a name), a "#/" route or a "name=" query or fragment (after the root "/" or not), so a
// file name asked about ("prepare.test.ts?") or imported with a suffix ("vite.config.ts?raw",
// "install.so#L3") stays a word.
const HOSTED = String.raw`(?:(?:${LABEL}){2,}[a-z]{2,}|${LABEL}(?:app|so|run|info|to))${PORT}(?=\/[\p{L}\p{N}_@~%-]|\/?#\/|\/?[?#][\w.\[\]-]+=)`;
// A URL, or a schemeless address with a path or query (example.com/private?code=1) that doesn't
// continue a name, path or email. It runs to the next space, apostrophes included
// (/O'Connor?code=1), so no part of a path or query is left to be read.
const URL_CHARS = String.raw`[^\s<>"\x60]+`;
const URL_RUN = new RegExp(String.raw`https?:\/\/${URL_CHARS}|(?<![\p{L}\p{N}.@/_\\-])(?:${HOST}[/?#]|${HOSTED})${URL_CHARS}`, "giu");
// The rest of an address chat cut its link short of: up to a space, or a dash, ellipsis or
// double quote, which chat ends links at because a real address would percent-encode them.
const GLUED = /^[^\s<>"\x60“”«»…–—]+/;
// Sentence punctuation and closing quotes after an address, which are read as written.
const URL_TRAIL = /[.,;:!?'’)\]}]+$/;
// Link words that are themselves an address: a URL with a scheme, or a schemeless address.
const ADDRESS = new RegExp(String.raw`^(?:[a-z][a-z0-9+.-]*:\/\/\S+|(?:${HOST}|${HOSTED})(?:[/?#]\S*)?)$`, "iu");
const SENTENCE_END = /[.!?…:;]$/;

function skipped(el: Element): boolean {
  // A role="img" element is a picture made of elements (a reaction count): its label is for screen readers.
  if (SKIP.has(el.tagName) || el.getAttribute("aria-hidden") === "true" || el.getAttribute("role") === "img") return true;
  // Yoke's own note on an image it can't show isn't the reply's words.
  if (el.classList.contains("media-missing")) return true;
  // Controls (copy buttons, image buttons) aren't the reply's words; a task pill's opener holds its id.
  return el.tagName === "BUTTON" && !el.classList.contains("pill-open");
}

function host(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./i, "") || null;
  } catch {
    return null;
  }
}

/** The first and last text positions inside `el`, or null when it has no text. */
function textSpan(el: Element): Stand | null {
  const walker = el.ownerDocument.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */);
  let first: Text | null = null;
  let last: Text | null = null;
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    if (!n.data.length) continue;
    first ??= n;
    last = n;
  }
  return first && last ? { from: { node: first, offset: 0 }, to: { node: last, offset: last.data.length } } : null;
}

class Reader {
  blocks: Block[] = [];
  private cur: Block = { text: "", src: [] };
  /** Set right after a link read as its site: chat ends a link at some characters an address
   *  can hold (example.com/Zoë’s/reset?token=1 links only up to "Zoë"), so the text glued to
   *  it, up to GLUED's stops or the end of the link's element, is the rest of that address and
   *  is never read. */
  private glued = false;

  private push(ch: string, src: Source) {
    if (/\s/.test(ch)) {
      if (!this.cur.text.length || this.cur.text.endsWith(" ")) return;
      ch = " ";
    }
    this.cur.text += ch;
    this.cur.src.push(src);
  }

  private say(words: string, src: Source) {
    for (const ch of words) for (let i = 0; i < ch.length; i++) this.push(ch[i], src);
  }

  /** Ends the current sentence before another item, adding `mark` unless it already ends one. */
  separate(mark: "." | ",") {
    const t = this.cur.text.trimEnd();
    if (!t.length) return;
    this.trim();
    if (!SENTENCE_END.test(t) && !(mark === "," && t.endsWith(","))) this.push(mark, null);
    this.push(" ", null);
  }

  private trim() {
    while (this.cur.text.endsWith(" ")) {
      this.cur.text = this.cur.text.slice(0, -1);
      this.cur.src.pop();
    }
  }

  close() {
    this.trim();
    if (this.cur.text.length) this.blocks.push(this.cur);
    this.cur = { text: "", src: [] };
  }

  text(node: Text) {
    const s = node.data;
    let at = 0;
    if (this.glued) {
      this.glued = false;
      at = (GLUED.exec(s)?.[0] ?? "").replace(URL_TRAIL, "").length;
    }
    for (const m of s.matchAll(URL_RUN)) {
      if (m.index < at) continue;
      const url = m[0].replace(URL_TRAIL, "");
      const start = m.index;
      for (; at < start; at++) this.push(s[at], { node, offset: at });
      const name = host(/^https?:\/\//i.test(url) ? url : `https://${url}`);
      this.say(name ? `link to ${name}` : "a link", { from: { node, offset: start }, to: { node, offset: start + url.length } });
      at = start + url.length;
    }
    for (; at < s.length; at++) this.push(s[at], { node, offset: at });
  }

  /** Reads a link whose words are an address as "link to <host>", so its path and query are
   *  never spoken or sent to a voice; returns false for a link with ordinary words, including a
   *  file name such as "prepare.ts" that links somewhere else. */
  private address(el: Element): boolean {
    const shown = (el.textContent ?? "").trim();
    const span = textSpan(el);
    if (!span || !shown || /\s/.test(shown)) return false;
    const name = host(/^[a-z][a-z0-9+.-]*:\/\//i.test(shown) ? shown : `https://${shown}`);
    const target = host(el.getAttribute("data-href") ?? "");
    if (!ADDRESS.test(shown) && !(name && name === target)) return false;
    // Words naming another site than the link opens (not a parent domain of it) are read as
    // "a link": neither host is right.
    const same = !target || (!!name && (target === name || target.endsWith(`.${name}`)));
    this.say(name && same ? `link to ${name}` : "a link", span);
    this.glued = true;
    return true;
  }

  element(el: Element) {
    this.glued = false;
    if (skipped(el)) return;
    if (el.tagName === "A" && this.address(el)) return;
    if (el.tagName === "PRE") {
      this.close();
      const span = textSpan(el);
      if (span) this.say("Code omitted.", span);
      this.close();
      return;
    }
    const paragraph = PARAGRAPH.has(el.tagName);
    if (paragraph) this.close();
    else if (el.tagName === "LI" || el.tagName === "TR") this.separate(".");
    else if (el.tagName === "TD" || el.tagName === "TH") {
      if (el.previousElementSibling) this.separate(",");
    } else if (el.tagName === "BR") this.push(" ", null);
    for (const child of el.childNodes) {
      if (child.nodeType === 3) this.text(child as Text);
      else if (child.nodeType === 1) this.element(child as Element);
    }
    this.glued = false;
    if (paragraph) this.close();
  }
}

/** Where to end the next part of `text` from `from`: after the last sentence end within `max`
 *  characters, else at the last space, else at `max` (never between an emoji's two halves). */
function cut(text: string, from: number, max: number): number {
  if (text.length - from <= max) return text.length;
  const limit = from + max;
  const window = text.slice(from, limit + 1);
  let best = -1;
  for (const m of window.matchAll(/[.!?…]["')\]]*(?=\s)/g)) best = m.index + m[0].length;
  if (best > 0) return from + best;
  const space = window.lastIndexOf(" ");
  if (space > 0) return from + space;
  let at = limit;
  const code = text.charCodeAt(at - 1);
  if (code >= 0xd800 && code <= 0xdbff) at--;
  return at;
}

function pieces(src: Source[]): Piece[] {
  const out: Piece[] = [];
  src.forEach((s, i) => {
    if (!s) return;
    const prev = out[out.length - 1];
    if ("node" in s) {
      if (prev?.exact && prev.end === i && prev.to.node === s.node && prev.to.offset === s.offset) {
        prev.end = i + 1;
        prev.to = { node: s.node, offset: s.offset + 1 };
        return;
      }
      out.push({ start: i, end: i + 1, from: s, to: { node: s.node, offset: s.offset + 1 }, exact: true });
      return;
    }
    if (prev && !prev.exact && prev.end === i && prev.from === s.from) {
      prev.end = i + 1;
      return;
    }
    out.push({ start: i, end: i + 1, from: s.from, to: s.to, exact: false });
  });
  return out;
}

/** The reply in `root` as spoken paragraphs of at most `max` characters, in reading order.
 *  Fenced code becomes "Code omitted.", a web address becomes "link to <host>", controls and images
 *  are left out, and list items and table cells are read as separate sentences. */
export function prepareSpeech(root: Element, max = MAX_PARAGRAPH): SpokenParagraph[] {
  const reader = new Reader();
  reader.element(root);
  reader.close();
  const out: SpokenParagraph[] = [];
  for (const block of reader.blocks) {
    // Mask complete tokens before splitting. Padding keeps the provider's UTF-16 ranges usable
    // with the original DOM map, including after an oversized token crosses a paragraph cut.
    const safe = redactSecrets(block.text, (word) => "redacted".padEnd(word.length));
    for (let from = 0; from < block.text.length;) {
      const end = cut(block.text, from, max);
      let a = from;
      let b = end;
      while (a < b && block.text[a] === " ") a++;
      while (b > a && block.text[b - 1] === " ") b--;
      if (b > a) {
        const paragraph = { text: block.text.slice(a, b), pieces: pieces(block.src.slice(a, b)) };
        const naturalText = safe.slice(a, b);
        out.push(naturalText === paragraph.text ? paragraph : { ...paragraph, naturalText });
      }
      from = end;
    }
  }
  return out;
}

/** The page range for spoken characters [start, end) of `p`, e.g. a word a voice is saying;
 *  null when none of them came from the page. */
export function spokenRange(p: SpokenParagraph, start: number, end: number): Range | null {
  const inside = p.pieces.filter((x) => x.start < end && x.end > start);
  if (!inside.length) return null;
  const first = inside[0];
  const last = inside[inside.length - 1];
  const from = first.exact ? { node: first.from.node, offset: first.from.offset + Math.max(0, start - first.start) } : first.from;
  const to = last.exact ? { node: last.from.node, offset: last.from.offset + (Math.min(end, last.end) - last.start) } : last.to;
  const range = from.node.ownerDocument.createRange();
  range.setStart(from.node, from.offset);
  range.setEnd(to.node, to.offset);
  return range;
}
