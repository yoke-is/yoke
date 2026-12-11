// A small, safe Markdown subset for agent replies: paragraphs, bullet and
// numbered lists, fenced code, headings (shown bold), bold, italic, inline
// code and http(s) links. It produces a tree of plain strings, never HTML, so
// the renderer only ever creates text nodes: markup in a reply shows as text.

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "strong" | "em"; children: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "link"; href: string; children: Inline[] };

export type Block =
  | { kind: "p"; inline: Inline[] }
  | { kind: "ul"; items: Inline[][] }
  | { kind: "ol"; start: number; items: Inline[][] }
  | { kind: "code"; text: string };

/** The URL if it is http or https, else null. */
export function safeHref(href: string): string | null {
  try {
    const u = new URL(href);
    return u.protocol === "http:" || u.protocol === "https:" ? href : null;
  } catch {
    return null;
  }
}

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*(\d{1,9})[.)]\s+(.*)$/;

type Item = { kind: "ul" | "ol"; start: number; text: string };

function listItem(line: string): Item | null {
  const b = BULLET.exec(line);
  if (b) return { kind: "ul", start: 1, text: b[1] ?? "" };
  const n = NUMBERED.exec(line);
  if (n) return { kind: "ol", start: Number(n[1]), text: n[2] ?? "" };
  return null;
}

export function parseMarkdown(src: string): Block[] {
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
      // A blank line between items of the same list doesn't end it.
      const next = lines.slice(i + 1).find((l) => l.trim());
      if (list && !(next && listItem(next)?.kind === list.kind)) flushList();
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      flushPara();
      flushList();
      const marker = fence[1] ?? "```";
      const body: string[] = [];
      for (i++; i < lines.length && !(lines[i] ?? "").trim().startsWith(marker); i++) body.push(lines[i] ?? "");
      blocks.push({ kind: "code", text: body.join("\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flushPara();
      flushList();
      blocks.push({ kind: "p", inline: [{ kind: "strong", children: parseInline(heading[1] ?? "") }] });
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

const PUNCT = /[!-/:-@[-`{-~]/;
const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** Unescaped occurrences of `ch` in `s`. */
function count(s: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === ch) n++;
  }
  return n;
}

/** Where emphasis whose content starts at `start` closes with `delim`, or -1. */
function closer(s: string, start: number, delim: string): number {
  const ch = delim[0] ?? "*";
  for (let j = s.indexOf(delim, start + 1); j !== -1; j = s.indexOf(delim, j + 1)) {
    if (s[j - 1] === "\\" || isSpace(s[j - 1])) continue;
    if (ch === "_" && isWord(s[j + delim.length])) continue;
    // Inner markers of the same kind must pair up: "**b *c***" closes on the last two, and a
    // single marker never closes on half of an inner double one.
    const inner = count(s.slice(start, j), ch);
    if (inner % 2 !== 0) continue;
    if (delim.length === 1 && s[j + 1] === ch) continue;
    return j;
  }
  return -1;
}

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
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
      const m = new RegExp(`(?<!\`)\`{${n}}(?!\`)`).exec(s.slice(i + n));
      if (m) {
        flush();
        let code = s.slice(i + n, i + n + m.index);
        if (code.length > 1 && code.startsWith(" ") && code.endsWith(" ")) code = code.slice(1, -1);
        out.push({ kind: "code", text: code });
        i += n + m.index + n;
      } else {
        buf += "`".repeat(n);
        i += n;
      }
      continue;
    }
    if (c === "[") {
      const m = /^\[([^\]\n]+)\]\(\s*([^\s()]+(?:\([^\s()]*\)[^\s()]*)*)(?:\s+"[^"]*")?\s*\)/.exec(s.slice(i));
      const href = m ? safeHref(m[2] ?? "") : null;
      if (m && href) {
        flush();
        out.push({ kind: "link", href, children: parseInline(m[1] ?? "") });
        i += m[0].length;
        continue;
      }
    }
    if (c === "*" || c === "_") {
      const delim = s[i + 1] === c ? c + c : c;
      const opens = !isSpace(s[i + delim.length]) && !(c === "_" && isWord(s[i - 1]));
      const j = opens ? closer(s, i + delim.length, delim) : -1;
      if (j > i + delim.length) {
        flush();
        out.push({ kind: delim.length === 2 ? "strong" : "em", children: parseInline(s.slice(i + delim.length, j)) });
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
