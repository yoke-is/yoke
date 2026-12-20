// Hides what a live stream's audience must not see, on the server, before the
// text is sent to a viewer. A port of the Mac's redactor (src-tauri/src/redact.rs)
// and of its strict secret screen (src-tauri/src/secrets.rs): both answer to
// test-fixtures/stream-redaction.json, and this one must reproduce every output in
// test-fixtures/redaction-golden.json, which the Rust tests write, so the two can't
// drift without a test failing.
//
// A hidden span becomes a placeholder that carries its kind and a coarsened
// length, never one of its characters: U+E000, the kind's letter, the length in
// decimal, U+E001.
//
// Rust's `regex` crate is Unicode-aware where JavaScript's is not, so its `\d`,
// `\w`, `\s` and `\b` are spelled out below as the classes it means. Offsets here
// are UTF-16 indices; lengths that reach the output count code points, as Rust's
// `chars().count()` does.

export const OPEN = "\uE000";
export const CLOSE = "\uE001";

/** In order of precedence: overlapping spans merge into the earliest kind. */
export const KINDS = ["secret", "env", "link", "url", "email", "phone", "address", "path", "ip", "card", "person", "withheld"] as const;
export type Kind = (typeof KINDS)[number];

const LETTERS: Record<Kind, string> = {
  secret: "s",
  env: "v",
  link: "k",
  url: "u",
  email: "e",
  phone: "p",
  address: "a",
  path: "h",
  ip: "i",
  card: "c",
  person: "n",
  withheld: "x",
};

export function letter(kind: Kind): string {
  return LETTERS[kind];
}

/** `floor` is what no outside audience ever gets: keys, settings' values,
 * capability links and private URLs. `full` adds every other kind. */
export type Level = "none" | "floor" | "full";

/** The people the server knows by name. `names` are hidden at `full`; the
 * host's own name and the agents' names are not. */
export interface People {
  host?: string;
  names: string[];
  agents: string[];
}

export interface Span {
  start: number;
  end: number;
  kind: Kind;
}

// Rust regex's Unicode classes. `\w` is Alphabetic, marks, decimal digits,
// connector punctuation and the joiners; `\s` is White_Space, which differs from
// JavaScript's `\s` on U+0085 and U+FEFF.
const W = String.raw`[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]`;
const SP = String.raw`\t-\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000`;
const B = String.raw`(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
const D = String.raw`\p{Nd}`;

const WORD_CHAR = new RegExp(`^${W}$`, "u");
const SPACE_CHAR = new RegExp(`^[${SP}]$`, "u");
const ALNUM = /^[\p{Alphabetic}\p{N}]$/u;

function isSpace(c: string): boolean {
  return SPACE_CHAR.test(c);
}

function isAlnum(c: string | undefined): boolean {
  return c !== undefined && ALNUM.test(c);
}

function trimEnd(s: string): string {
  return s.replace(new RegExp(`[${SP}]+$`, "u"), "");
}

function trim(s: string): string {
  return trimEnd(s).replace(new RegExp(`^[${SP}]+`, "u"), "");
}

function chars(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** The code point that ends just before `at`. */
function charBefore(text: string, at: number): string | undefined {
  if (at <= 0) return undefined;
  const low = text.charCodeAt(at - 1);
  if (low >= 0xdc00 && low <= 0xdfff && at >= 2) {
    const high = text.charCodeAt(at - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(at - 2, at);
  }
  return text[at - 1];
}

/** The code point that starts at `at`. */
function charAt(text: string, at: number): string | undefined {
  if (at >= text.length) return undefined;
  return String.fromCodePoint(text.codePointAt(at)!);
}

function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** The placeholder for `count` hidden characters of `kind`. The length is
 * rounded up to a multiple of 4, at least 4 and at most 48, so a blur doesn't
 * tell a 4-digit PIN from a 6-digit one. */
export function placeholder(kind: Kind, count: number): string {
  const len = Math.min(48, Math.max(4, Math.ceil(count / 4) * 4));
  return `${OPEN}${LETTERS[kind]}${len}${CLOSE}`;
}

const DELIMITERS = /[\uE000\uE001]/g;

/** The text with every span replaced by its placeholder, and the placeholder
 * delimiters dropped from everything else, so a placeholder in the result can
 * only have come from here. */
function apply(text: string, spans: Span[]): string {
  let out = "";
  let at = 0;
  for (const s of spans) {
    out += text.slice(at, s.start).replace(DELIMITERS, "");
    out += placeholder(s.kind, chars(text.slice(s.start, s.end)));
    at = s.end;
  }
  return out + text.slice(at).replace(DELIMITERS, "");
}

export function redact(text: string, level: Level, people: People): string {
  if (level === "none") return text;
  return apply(text, spans(text, level, people));
}

const RANK = new Map(KINDS.map((k, i) => [k, i]));

/** Sorted, non-overlapping ranges of `text` to hide at `level`. */
export function spans(text: string, level: Level, people: People): Span[] {
  if (level === "none") return [];
  const [norm, map] = normalize(text);
  const hits: Span[] = [];
  for (const [start, end] of secretSpans(norm, true)) hits.push({ start, end, kind: "secret" });
  env(norm, hits);
  for (const { start, end, kind, floor } of urls(norm)) {
    if (floor || level === "full") hits.push({ start, end, kind });
  }
  if (level === "full") fullOnly(norm, people, hits);
  const mapped: Span[] = hits
    .filter((h) => h.end > h.start)
    .map((h) => ({ start: map[h.start], end: map[h.end - 1] + 1, kind: h.kind }));
  for (const [start, end] of tagRuns(text)) mapped.push({ start, end, kind: "withheld" });
  mapped.sort((a, b) => a.start - b.start || RANK.get(a.kind)! - RANK.get(b.kind)!);
  const merged: Span[] = [];
  for (const h of mapped) {
    const last = merged[merged.length - 1];
    if (last && h.start < last.end) {
      last.end = Math.max(last.end, h.end);
      if (RANK.get(h.kind)! < RANK.get(last.kind)!) last.kind = h.kind;
    } else {
      merged.push({ ...h });
    }
  }
  return merged;
}

function isTag(cp: number): boolean {
  return cp >= 0xe0020 && cp <= 0xe007f;
}

function isFormat(cp: number): boolean {
  return (
    cp === 0xad ||
    cp === 0x61c ||
    cp === 0x180e ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    (cp >= 0x2066 && cp <= 0x206f) ||
    cp === 0xfeff ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    cp === 0xe0001 ||
    isTag(cp) ||
    cp === 0x34f ||
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x3164 ||
    cp === 0xffa0 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef) ||
    cp === 0xe000 ||
    cp === 0xe001
  );
}

/** Runs of more than 7 Unicode tag characters. A flag such as England's uses a
 * few; a longer run can spell out hidden ASCII, a key included. Other format
 * characters inside a run are part of it. */
function tagRuns(text: string): [number, number][] {
  const out: [number, number][] = [];
  let run: [number, number, number] | null = null;
  for (let at = 0; at < text.length; ) {
    const cp = text.codePointAt(at)!;
    const len = cp > 0xffff ? 2 : 1;
    if (isTag(cp)) {
      run = run ? [run[0], at + len, run[2] + 1] : [at, at + len, 1];
    } else if (isFormat(cp)) {
      // Other invisible characters between tags don't break the run.
    } else if (run) {
      if (run[2] > 7) out.push([run[0], run[1]]);
      run = null;
    }
    at += len;
  }
  if (run && run[2] > 7) out.push([run[0], run[1]]);
  return out;
}

/** `text` without format characters, and for each of its UTF-16 units the
 * index of the same unit in `text`. */
function normalize(text: string): [string, number[]] {
  let norm = "";
  const map: number[] = [];
  for (let at = 0; at < text.length; ) {
    const cp = text.codePointAt(at)!;
    const len = cp > 0xffff ? 2 : 1;
    if (!isFormat(cp)) {
      norm += text.slice(at, at + len);
      for (let i = 0; i < len; i++) map.push(at + i);
    }
    at += len;
  }
  return [norm, map];
}

// --- Keys: src-tauri/src/secrets.rs, strict mode included ---

const PREFIXES = ["sk-ant-", "sk-", "spk_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "xoxb-", "xoxp-", "xoxa-", "xoxr-", "xoxs-", "AKIA", "ASIA"];
const STRICT_PREFIXES = ["sk_", "rk_", "pk_", "npm_", "glpat-", "AIza", "xapp-", "shpat_", "eyJ"];
const PUBLIC_LINKS = ["https://chief.bot/shared/capture/", "https://chief.bot/shared/chat/"];

function indicesOf(word: string, p: string): number[] {
  const out: number[] = [];
  for (let at = word.indexOf(p); at >= 0; at = word.indexOf(p, at + 1)) out.push(at);
  return out;
}

const ASCII_ALNUM = /^[A-Za-z0-9]$/;

function prefixed(word: string): boolean {
  return PREFIXES.some((p) =>
    indicesOf(word, p).some(
      (at) => (at === 0 || !ASCII_ALNUM.test(word[at - 1])) && word.length - at - p.length >= (p === "AKIA" || p === "ASIA" ? 16 : 8),
    ),
  );
}

function suspicious(word: string): boolean {
  if (prefixed(word)) return true;
  if (word.length < 32) return false;
  const counts = new Map<string, number>();
  for (const c of word) counts.set(c, (counts.get(c) ?? 0) + 1);
  let entropy = 0;
  for (const n of counts.values()) {
    const p = n / word.length;
    entropy -= p * Math.log2(p);
  }
  return entropy >= 4 || (word.length >= 40 && /^[0-9A-Fa-f]+$/.test(word) && entropy >= 3);
}

const isKeyChar = (c: string | undefined): boolean => c !== undefined && /^[A-Za-z0-9_+/=-]$/.test(c);

/** The public link `rest` starts with, and its id: a base, then an id, then at most one `/`. */
function publicLink(rest: string): [string, string] | null {
  const base = PUBLIC_LINKS.find((b) => rest.startsWith(b));
  if (!base) return null;
  const id = rest.slice(base.length);
  let len = id.search(/[^A-Za-z0-9_-]/);
  if (len < 0) len = id.length;
  let end = len;
  if (id[len] === "/" && !isKeyChar(id[len + 1])) end += 1;
  if (len < 1 || len > 64 || isKeyChar(id[end])) return null;
  return [rest.slice(0, base.length + end), id.slice(0, len)];
}

function strictPrefixed(word: string): boolean {
  return STRICT_PREFIXES.some((p) =>
    indicesOf(word, p).some((at) => {
      const tail = word.slice(at + p.length);
      return (at === 0 || !/^[A-Za-z0-9_]$/.test(word[at - 1])) && tail.length >= 8 && /[A-Z0-9]/.test(tail);
    }),
  );
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** A run of 24 or more hex digits anywhere in the word, or a UUID: a full SHA
 * or an id, whatever its entropy. */
function strictHex(word: string): boolean {
  return /[0-9A-Fa-f]{24}/.test(word) || UUID.test(word);
}

/** A PEM block from its BEGIN line to its END line, or to the end of the text
 * when the END line is missing. */
const PEM = /-----BEGIN [A-Z0-9 ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*-----|$)/g;

/** Ranges of `text` the key screen hides. `strict` is the screen for text that
 * leaves the project: no public-link exemption, more prefixes, JWTs whole (dots
 * joined into the word), every long hex run, UUIDs and PEM blocks. */
export function secretSpans(text: string, strict: boolean): [number, number][] {
  const out: [number, number][] = [];
  const pem: [number, number][] = strict ? Array.from(text.matchAll(PEM), (m) => [m.index!, m.index! + m[0].length]) : [];
  let at = 0;
  while (at < text.length) {
    const block = pem.find((r) => r[0] === at);
    if (block) {
      out.push([block[0], block[1]]);
      at = block[1];
      continue;
    }
    const c = charAt(text, at)!;
    const rest = text.slice(at);
    const stop = (pem.find((r) => r[0] > at)?.[0] ?? text.length) - at;
    const link = strict ? null : publicLink(rest);
    let len: number;
    let hide: boolean;
    if (link) {
      len = link[0].length;
      hide = prefixed(link[1]);
    } else if (isKeyChar(c)) {
      const wordEnd = rest.search(/[^A-Za-z0-9_+/=-]/);
      len = Math.min(wordEnd < 0 ? rest.length : wordEnd, stop);
      const jwt = strict && rest.startsWith("eyJ");
      if (jwt) {
        const jwtEnd = rest.search(/[^A-Za-z0-9_+/=.-]/);
        len = Math.min(jwtEnd < 0 ? rest.length : jwtEnd, stop);
        len = rest.slice(0, len).replace(/\.+$/, "").length;
      }
      const word = rest.slice(0, len);
      hide = suspicious(word) || (strict && ((jwt && len >= 11) || strictPrefixed(word) || strictHex(word)));
    } else {
      len = c.length;
      hide = false;
    }
    if (hide) out.push([at, at + len]);
    at += len;
  }
  return out;
}

// --- Settings' values ---

const ENV_LINE = new RegExp(
  String.raw`(?<![^\n])[ \t]*(?:export[ \t]+)?(?:[A-Z][A-Z0-9_]*[ \t]*=|[A-Z][A-Z0-9]*_[A-Z0-9_]*[ \t]*:)[ \t]*(?<v>[^\r\n]*[^${SP}])`,
  "gu",
);
const ENV_INLINE = new RegExp(String.raw`${B}[A-Z][A-Z0-9]*_[A-Z0-9_]*=(?<v>[^${SP}"'\x60]+)`, "gu");
const ENV_NAMED = new RegExp(
  String.raw`(?<pre>[?&#;])?(?<k>(?:${W}|[.-])*(?:key|token|secret|password|passwd|pwd|auth|credential|dsn|private)(?:${W}|[.-])*)["']?[ \t]*[:=][ \t]*(?:"(?<q>(?:[^"\\\r\n]|\\[^\n])+)"|'(?<s>(?:[^'\\\r\n]|\\[^\n])+)'|(?<v>[^${SP}:][^\r\n]*))`,
  "giu",
);
const CREDENTIAL_WORDS = ["key", "token", "secret", "password", "passwd", "pwd", "auth", "credential", "dsn", "private"];

/** Where a named group of `m` starts, from the indices a regex with the `d` flag records. */
function groupStart(m: RegExpExecArray, name: string): number | null {
  const indices = (m as RegExpExecArray & { indices?: { groups?: Record<string, [number, number] | undefined> } }).indices;
  const at = indices?.groups?.[name];
  return at ? at[0] : null;
}

/** Settings' values: `NAME=value` and `NAME_PART: value` lines, inline
 * `NAME_PART=value`, and any key named like a credential, in prose, JSON, YAML or
 * a URL's query. The name stays; the value is hidden. */
function env(text: string, hits: Span[]): void {
  for (const regex of [ENV_LINE, ENV_INLINE]) {
    const re = new RegExp(regex.source, regex.flags + "d");
    for (const m of text.matchAll(re)) {
      const start = groupStart(m as RegExpExecArray, "v");
      if (start !== null) hits.push({ start, end: start + m.groups!.v.length, kind: "env" });
    }
  }
  const named = new RegExp(ENV_NAMED.source, ENV_NAMED.flags + "d");
  let at = 0;
  for (;;) {
    named.lastIndex = at;
    const m = named.exec(text);
    if (!m) break;
    const keyStart = groupStart(m, "k")!;
    // A match can run to the end of the line; the next search starts where this
    // one's hidden value ends, so a second credential on the line is still found.
    // The key is never empty, so each search starts further on.
    at = keyStart + m.groups!.k.length;
    // `author` names a person, not a credential; `authorization` still counts.
    const name = m.groups!.k.toLowerCase().replaceAll("authoriz", "auth").replaceAll("authoris", "auth").replaceAll("author", "");
    if (!CREDENTIAL_WORDS.some((w) => name.includes(w))) continue;
    const group = ["q", "s", "v"].find((g) => m.groups![g] !== undefined);
    if (!group) continue;
    const start = groupStart(m, group)!;
    let end = start + m.groups![group].length;
    if (group === "v") {
      // In a URL's query or fragment the value ends at the next parameter;
      // anywhere else it is the rest of the line, spaces and all.
      const value = text.slice(start, end);
      let len = -1;
      if (m.groups!.pre !== undefined) {
        for (let i = 0; i < value.length; ) {
          const c = charAt(value, i)!;
          if (isSpace(c) || "&#\"'<>`".includes(c)) {
            len = i;
            break;
          }
          i += c.length;
        }
      }
      end = start + (len >= 0 ? len : trimEnd(value).length);
    }
    at = Math.max(at, end);
    hits.push({ start, end, kind: "env" });
  }
}

// --- URLs and links ---

const URL_RE = new RegExp(
  String.raw`${B}(?:[a-z][a-z0-9+.-]*:\/\/[^${SP}<>"'\x60]+|www\.[^${SP}<>"'\x60]+|(?:${W}|[.+-])+@(?:${W}|-)+(?:\.(?:${W}|-)+)+:(?:${W}|[./~-])+|(?:[a-z0-9-]+\.)+[a-z]{2,24}\/[^${SP}<>"'\x60]*)`,
  "giu",
);

const SHARE_HOSTS = [
  "zoom.us",
  "docs.google.com",
  "drive.google.com",
  "meet.google.com",
  "dropbox.com",
  "dropboxusercontent.com",
  "figma.com",
  "loom.com",
  "notion.so",
  "notion.site",
  "gist.github.com",
  "hooks.slack.com",
  "ngrok.app",
  "ngrok.io",
  "ngrok-free.app",
  "pages.dev",
  "vercel.app",
  "netlify.app",
  "workers.dev",
];

const PRIVATE_SUFFIXES = [".local", ".internal", ".lan", ".corp", ".home.arpa", ".localhost"];

function onHost(host: string, domain: string): boolean {
  return host === domain || (host.endsWith(domain) && host.slice(0, host.length - domain.length).endsWith("."));
}

const URL_TRAIL = /[.,;:!?*_'"\]}]+$/;

/** Every URL with its kind, and whether it is hidden at the floor too. */
function urls(text: string): { start: number; end: number; kind: Kind; floor: boolean }[] {
  const out: { start: number; end: number; kind: Kind; floor: boolean }[] = [];
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0];
    for (;;) {
      let trimmed = url.replace(URL_TRAIL, "");
      if (trimmed.endsWith(")")) {
        const t = trimmed.slice(0, -1);
        if (count(t, "(") < count(t, ")") + 1) trimmed = t;
      }
      if (trimmed.length === url.length) break;
      url = trimmed;
    }
    const kind = urlKind(url);
    if (kind) out.push({ start: m.index!, end: m.index! + url.length, kind: kind[0], floor: kind[1] });
  }
  return out;
}

function count(s: string, c: string): number {
  return s.split(c).length - 1;
}

/** `null` for a URL anyone may see (the docs pages of yoke.is). */
function urlKind(url: string): [Kind, boolean] | null {
  const lower = asciiLower(url);
  let scheme = "";
  let rest = lower;
  const sep = lower.indexOf("://");
  if (sep >= 0) {
    scheme = lower.slice(0, sep);
    rest = lower.slice(sep + 3);
  } else if (!lower.startsWith("www.")) {
    // `user@host:path`, as git writes it, or a bare `host/path`.
    const at = lower.indexOf("@");
    if (at >= 0 && !lower.slice(0, at).includes("/")) {
      const inner = urlKind(`ssh://${lower.slice(at + 1)}`);
      return inner ? ["url", inner[1]] : null;
    }
  }
  const hash = rest.indexOf("#");
  const fragment = hash >= 0 ? rest.slice(hash + 1) : "";
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd >= 0 ? rest.slice(0, authorityEnd) : rest;
  const path = rest.slice(authority.length);
  const userinfo = authority.includes("@");
  const hostport = authority.slice(authority.lastIndexOf("@") + 1);
  const host = (hostport.startsWith("[") ? hostport.slice(1).split("]")[0] : hostport.split(":")[0]).replace(/\.+$/, "");
  const keyed = fragment.split("&").some((p) => p.startsWith("k=") || p.startsWith("i=") || p.startsWith("w="));
  const yoke = onHost(host, "yoke.is");
  const capability = ["/join", "/s/", "/live"].some((p) => path.startsWith(p));
  if (
    scheme === "yoke" ||
    keyed ||
    (yoke && capability) ||
    SHARE_HOSTS.some((d) => onHost(host, d)) ||
    (onHost(host, "chief.bot") && path.startsWith("/shared"))
  ) {
    return ["link", true];
  }
  const isPrivate =
    userinfo ||
    host === "localhost" ||
    !host.includes(".") ||
    dottedQuad(host) !== null ||
    parseIpv6(host) !== null ||
    PRIVATE_SUFFIXES.some((s) => host.endsWith(s));
  if (isPrivate) return ["url", true];
  if ((host === "yoke.is" || host === "www.yoke.is") && (path === "/docs" || path.startsWith("/docs/"))) return null;
  return ["url", false];
}

// --- Everything else Hide sensitive data hides ---

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/gu;
const PHONE = new RegExp(String.raw`(?:\+${D}{1,3}[ .-]?)?(?:\(${D}{1,5}\)[ .-]?)?${D}{1,5}(?:[ .-]?${D}{1,5}){1,6}`, "gu");
const CARD = new RegExp(String.raw`${D}(?:[ -]?${D}){12,18}`, "gu");
const DATE = new RegExp(String.raw`^(?:${D}{4}[-/.]${D}{1,2}[-/.]${D}{1,2}|${D}{1,2}[-/.]${D}{1,2}[-/.]${D}{4})`, "u");
const ADDRESS = new RegExp(
  String.raw`${B}${D}{1,6}[A-Za-z]?(?:[ \t]+[A-Z][A-Za-z'.-]*){1,4}[ \t]+(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Court|Ct|Place|Pl)${B}\.?(?:,?[ \t]+(?:Apt|Apartment|Unit|Suite|Ste|Floor|Fl|#)\.?[ \t]*[A-Za-z0-9-]+)?(?:,[ \t]*[A-Z][A-Za-z]+(?:[ \t]+[A-Z][A-Za-z]+){0,3})?(?:,?[ \t]+[A-Z]{2}${B})?(?:,?[ \t]+${D}{5}(?:-${D}{4})?${B})?|${B}${D}{5}-${D}{4}${B}`,
  "gu",
);
const HOME = new RegExp(
  String.raw`(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)(?<n>[^\/\\${SP}"'\x60)\]]+)|(?:^|[${SP}("'\x60\[])~(?<t>[A-Za-z_][A-Za-z0-9_.-]*)`,
  "gud",
);
const IPV4 = new RegExp(String.raw`${D}{1,3}(?:\.${D}{1,3}){3}`, "gu");
const IPV6 = new RegExp(String.raw`(?:[0-9a-f]{1,4}|:)(?::[0-9a-f]{0,4}){2,7}(?:\.${D}{1,3}){0,3}`, "giu");

function fullOnly(text: string, people: People, hits: Span[]): void {
  for (const m of text.matchAll(EMAIL)) hits.push({ start: m.index!, end: m.index! + m[0].length, kind: "email" });
  for (const m of text.matchAll(CARD)) {
    if (alone(text, m.index!, m.index! + m[0].length, false) && luhn(m[0])) hits.push({ start: m.index!, end: m.index! + m[0].length, kind: "card" });
  }
  for (const m of text.matchAll(PHONE)) {
    const digits = (m[0].match(/[0-9]/g) ?? []).length;
    const card = digits >= 13 && luhn(m[0]);
    if (digits >= 10 && digits <= 15 && !card && dottedQuad(m[0]) === null && alone(text, m.index!, m.index! + m[0].length, false) && !DATE.test(m[0])) {
      hits.push({ start: m.index!, end: m.index! + m[0].length, kind: "phone" });
    }
  }
  for (const m of text.matchAll(ADDRESS)) hits.push({ start: m.index!, end: m.index! + m[0].length, kind: "address" });
  for (const m of text.matchAll(HOME)) {
    const group = m.groups!.n !== undefined ? "n" : m.groups!.t !== undefined ? "t" : null;
    if (group) {
      const start = groupStart(m as RegExpExecArray, group)!;
      hits.push({ start, end: start + m.groups![group].length, kind: "path" });
    }
  }
  for (const m of text.matchAll(IPV4)) {
    const quad = dottedQuad(m[0]);
    if (quad) {
      const [a, b, c] = quad;
      const docs = (a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
      if (!docs && alone(text, m.index!, m.index! + m[0].length, true)) hits.push({ start: m.index!, end: m.index! + m[0].length, kind: "ip" });
    }
  }
  for (const m of text.matchAll(IPV6)) {
    const start = m.index!;
    const end = start + m[0].length;
    const hex = (m[0].match(/[0-9A-Fa-f]/g) ?? []).length;
    const edge = (c: string | undefined) => c === undefined || !(isAlnum(c) || c === "_" || c === ":");
    const ip = parseIpv6(m[0]);
    if (ip) {
      const docs = ip[0] === 0x2001 && ip[1] === 0x0db8;
      if (hex >= 3 && !docs && edge(charBefore(text, start)) && edge(charAt(text, end))) hits.push({ start, end, kind: "ip" });
    }
  }
  peopleSpans(text, people, hits);
}

/** Four numbers of 0 to 255 joined by dots, leading zeros allowed. */
function dottedQuad(s: string): [number, number, number, number] | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^[0-9]+$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out as [number, number, number, number];
}

/** The eight groups of an IPv6 address written as Rust's `Ipv6Addr` parses it:
 * one `::` at most, groups of 1 to 4 hex digits, and an IPv4 address (no leading
 * zeros) in place of the last two groups. */
export function parseIpv6(s: string): number[] | null {
  let at = 0;
  const hexGroup = (): number | null => {
    const m = /^[0-9A-Fa-f]{1,4}/.exec(s.slice(at));
    if (!m) return null;
    // Rust reads at most four digits; a fifth makes the address invalid.
    at += m[0].length;
    return parseInt(m[0], 16);
  };
  const ipv4 = (): number[] | null => {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})/.exec(s.slice(at));
    if (!m) return null;
    const parts = m.slice(1).map((p) => (p.length > 1 && p.startsWith("0") ? NaN : Number(p)));
    if (parts.some((n) => !(n <= 255))) return null;
    at += m[0].length;
    return [(parts[0] << 8) | parts[1], (parts[2] << 8) | parts[3]];
  };
  // Reads up to `limit` groups, each but the first after a `:`; `v4` says the
  // last two came from an IPv4 address.
  let v4 = false;
  const groups = (limit: number): number[] => {
    const out: number[] = [];
    v4 = false;
    while (out.length < limit) {
      const save = at;
      if (out.length > 0) {
        if (s[at] !== ":") break;
        at++;
      }
      if (out.length < limit - 1) {
        const v4save = at;
        const quad = ipv4();
        if (quad) {
          out.push(...quad);
          v4 = true;
          return out;
        }
        at = v4save;
      }
      const g = hexGroup();
      if (g === null) {
        at = save;
        break;
      }
      out.push(g);
    }
    return out;
  };
  const head = groups(8);
  let result: number[];
  if (head.length === 8) {
    result = head;
  } else {
    // An IPv4 part can only end the address.
    if (v4 || s.slice(at, at + 2) !== "::") return null;
    at += 2;
    const tail = groups(7 - head.length);
    result = [...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail];
  }
  return at === s.length ? result : null;
}

/** Not part of a longer token. No letter, digit or `_` touches it, except an
 * extension written right after a number (`x45`, `Ext.45`). A `:` or `/` is
 * punctuation. An address (`ip`) is joined only by a `.` and a digit, as in a
 * longer version; a number is joined by a `.` or `-` and a letter or digit, as in
 * a bead id. Anything else counts as alone. */
function alone(text: string, start: number, end: number, ip: boolean): boolean {
  const joined = (sep: string, next: string | undefined) => {
    if (sep === "." && ip) return next !== undefined && /^[0-9]$/.test(next);
    if ((sep === "." || sep === "-") && !ip) return isAlnum(next);
    return false;
  };
  const b1 = charBefore(text, start);
  let left: boolean;
  if (b1 === undefined) left = true;
  else if (isAlnum(b1) || b1 === "_") left = false;
  else left = !joined(b1, charBefore(text, start - b1.length));
  const rest = text.slice(end);
  let extension = false;
  if (!ip) {
    let n = 0;
    if (/^ext/i.test(rest.slice(0, 3)) && rest.length >= 3) n = 3;
    else if (/^[xX]/.test(rest)) n = 1;
    if (n > 0) extension = /^[0-9]/.test(rest.slice(n).replace(/^[. ]+/, ""));
  }
  const a1 = charAt(text, end);
  let right: boolean;
  if (a1 === undefined) right = true;
  else if (extension) right = true;
  else if (isAlnum(a1) || a1 === "_") right = false;
  else right = !joined(a1, charAt(text, end + a1.length));
  return left && right;
}

function luhn(number: string): boolean {
  const digits = Array.from(number.matchAll(/[0-9]/g), (m) => Number(m[0]));
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  digits.reverse().forEach((d, i) => {
    sum += i % 2 === 1 ? (d * 2 > 9 ? d * 2 - 9 : d * 2) : d;
  });
  return sum % 10 === 0;
}

// --- People ---

function bare(s: string): string {
  return trim(trim(s).replace(/^@+/, "")).toLowerCase();
}

function sameName(known: string, name: string): boolean {
  return bare(known) !== "" && bare(known) === bare(name);
}

function isAgent(people: People, name: string): boolean {
  return people.agents.some((a) => sameName(a, name));
}

function isHost(people: People, name: string): boolean {
  return people.host !== undefined && sameName(people.host, name);
}

const LATIN = /^[A-Za-z\u00C0-\u024F\u1E00-\u1EFF]$/;
const MARK = /^\p{M}$/u;
const FOLDED: Record<string, string> = { ł: "l", ø: "o", đ: "d", ς: "σ" };

/** `mention_key` in src-tauri/src/control.rs: lowercase, with accents gone from
 * Latin letters while other scripts keep their marks, and ł ø đ ς folded. */
function mentionKey(s: string): string {
  let out = "";
  let afterLatin = false;
  for (const c of s.normalize("NFD")) {
    if (MARK.test(c) && afterLatin) continue;
    afterLatin = LATIN.test(c);
    out += c;
  }
  return Array.from(out.normalize("NFC").toLowerCase(), (c) => FOLDED[c] ?? c).join("");
}

const HANDLE_WORD = /^[\p{Alphabetic}\p{N}\p{M}_\u200C\u200D]$/u;

/** `handles` in src-tauri/src/control.rs: how the thread writes a name as an
 * @mention. "Zoë Smith" is `zoe-smith` and `zoe`. */
function handles(name: string): string[] {
  const words: string[] = [];
  let word = "";
  for (const c of mentionKey(name)) {
    if (HANDLE_WORD.test(c)) {
      word += c;
    } else {
      words.push(word);
      word = "";
    }
  }
  words.push(word);
  const kept = words
    .map((w) => w.replace(/^[\p{M}\u200C\u200D]+/u, "").replace(/[\u200C\u200D]+$/u, ""))
    .filter((w) => w !== "");
  const out = [kept.join("-")];
  if (kept.length > 1 && chars(kept[0]) > 1) out.push(kept[0]);
  return out.filter((h) => h !== "");
}

const encoder = new TextEncoder();

/** Rust's `String` order: by code point, which UTF-16 order is not. */
function compareCodePoints(a: string, b: string): number {
  const x = Array.from(a, (c) => c.codePointAt(0)!);
  const y = Array.from(b, (c) => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

/** The forms of the known people's names to hide: each full name and first name,
 * longest first (by UTF-8 length, as the Mac sorts them), without the host's or
 * an agent's, without most case duplicates and without any that hold no letter or
 * digit. */
export function nameForms(people: People): string[] {
  const forms: string[] = [];
  for (const raw of people.names) {
    const name = trim(raw);
    if (isHost(people, name)) continue;
    forms.push(name);
    const first = name.split(new RegExp(`[${SP}]+`, "u")).find((w) => w !== "");
    if (first !== undefined) forms.push(first);
    forms.push(...handles(name));
  }
  const kept = forms.filter((f) => Array.from(f).some((c) => isAlnum(c)) && !isAgent(people, f) && !isHost(people, f));
  const keyed = kept.map((f) => ({ f, len: encoder.encode(f).length, lower: f.toLowerCase() }));
  keyed.sort((a, b) => b.len - a.len || compareCodePoints(a.lower, b.lower));
  const out: string[] = [];
  for (const k of keyed) {
    if (out.length > 0 && out[out.length - 1].toLowerCase() === k.lower) continue;
    out.push(k.f);
  }
  return out;
}

function escape(s: string): string {
  return s.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

/** One case-insensitive, word-bounded pattern for `forms`: a boundary only at an
 * edge that is a word character, so a name that ends in `Jr.` or `²` matches whole. */
function namesPattern(forms: string[]): RegExp {
  const word = (c: string | undefined) => c !== undefined && WORD_CHAR.test(c);
  const alternatives = forms.map((f) => {
    const cs = Array.from(f);
    return `${word(cs[0]) ? B : ""}${escape(f)}${word(cs[cs.length - 1]) ? B : ""}`;
  });
  return new RegExp(`(?:${alternatives.join("|")})`, "giu");
}

/** Known people's full names and first names, matched without case at word
 * boundaries, `@mentions` included. A span that is exactly an agent's name is not
 * a person. */
function peopleSpans(text: string, people: People, hits: Span[]): void {
  const forms = nameForms(people);
  if (forms.length === 0) return;
  for (const m of text.matchAll(namesPattern(forms))) hits.push({ start: m.index!, end: m.index! + m[0].length, kind: "person" });
}
