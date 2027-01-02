/** Best-effort outbound screen, not a guarantee: prefer hiding a suspicious word
 * (including hashes/paths) to leaking a key. Keep in sync with secrets.rs and the
 * shared fixtures. Local source text is never changed. */
export const SECRET_MARKER = "[REDACTED SECRET]";
const PREFIXES = ["sk-ant-", "sk-", "spk_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "xoxb-", "xoxp-", "xoxa-", "xoxr-", "xoxs-", "AKIA", "ASIA"];

// Links anyone may open by design, so their ids aren't keys; only a known prefix in the id is hidden.
// Just the shape such a link has, for the kinds of Chief share link confirmed so far (one trailing
// slash allowed): anything else is screened like any other word.
const PUBLIC_LINK = /https:\/\/chief\.bot\/shared\/(?:capture|chat)\/([A-Za-z0-9_-]{1,64})\/?(?![A-Za-z0-9_+\/=-])/;
const PIECE = new RegExp(`${PUBLIC_LINK.source}|[A-Za-z0-9_+\\/=\\-]+`, "g");

function prefixed(word: string): boolean {
  return PREFIXES.some((p) => {
    for (let at = word.indexOf(p); at >= 0; at = word.indexOf(p, at + 1)) {
      if ((at === 0 || !/[A-Za-z0-9]/.test(word[at - 1])) && word.length - at - p.length >= (p === "AKIA" || p === "ASIA" ? 16 : 8)) return true;
    }
    return false;
  });
}

type Span = [from: number, to: number];

/** Where `text` holds words to hide, in order. */
function spans(text: string): Span[] {
  const out: Span[] = [];
  for (const m of text.matchAll(PIECE)) if (suspicious(m[0], m[1])) out.push([m.index, m.index + m[0].length]);
  return out;
}

function suspicious(word: string, id?: string): boolean {
  if (id !== undefined) return prefixed(id);
  if (prefixed(word)) return true;
  if (word.length < 32) return false;
  const counts = new Map<string, number>();
  for (const c of word) counts.set(c, (counts.get(c) ?? 0) + 1);
  let entropy = 0;
  for (const n of counts.values()) {
    const p = n / word.length;
    entropy -= p * Math.log2(p);
  }
  return entropy >= 4 || (word.length >= 40 && /^[a-fA-F0-9]+$/.test(word) && entropy >= 3);
}

/** A terminal's code, as `terminal_codes` in redact.rs has it. The group is a run of backslashes that starts
 *  none: taken whole, so a long one isn't tried again from each of its backslashes. */
const CODE = /(?:(?:\x1b|\\+(?:u001[bB]|u\{1[bB]\}|x1[bB]|0?33|[eE])|\^\[)(?:\[[0-?]*[ -/]*[@-Z\\-~]|[()*+][0-9A-Z])|(?:\x9b|\\+(?:u009[bB]|u\{9[bB]\}|x9[bB]))[0-?]*[ -/]*[@-Z\\-~]|(?:\(B)?\[[0-9;]*m)(?:\[[0-2]?K)*|(\\+)/g;
/** What a code is read as: a character that is part of no word. */
const READ_AS = "\ufff0";
/** The most codes that a stretch read from one goes on past, within its line, so the cost stays bounded. */
const CODES_READ = 8;

/** `spans` of `text`, however a terminal's codes in it are read, as `past_codes` in secrets.rs does: as
 *  written, with each code as the end of a word, and with the codes left out, whole and from each code
 *  between two parts of a word on. Not sorted. */
function pastCodes(text: string): Span[] {
  const hits = spans(text);
  const codes = [...text.matchAll(CODE)].filter((m) => m[1] === undefined);
  if (!codes.length) return hits;
  let coded = "";
  // Where each character of `coded` starts and ends in `text`.
  const starts: number[] = [], ends: number[] = [];
  let at = 0;
  const keep = (to: number) => {
    coded += text.slice(at, to);
    for (; at < to; at++) starts.push(at), ends.push(at + 1);
  };
  for (const m of codes) {
    keep(m.index);
    coded += READ_AS;
    starts.push(at);
    ends.push(at += m[0].length);
  }
  keep(text.length);
  for (const [a, b] of spans(coded)) hits.push([starts[a], ends[b - 1]]);
  const without = (from: number, to: number) => {
    let left = "";
    const went: number[] = [];
    for (let i = from; i < to; i++) if (coded[i] !== READ_AS) left += coded[i], went.push(i);
    for (const [a, b] of spans(left)) hits.push([starts[went[a]], ends[went[b - 1]]]);
  };
  without(0, coded.length);
  // The last character that isn't a code: several can stand in a row.
  let before = "";
  for (let i = 0; i < coded.length; i++) {
    if (coded[i] !== READ_AS) {
      before = coded[i];
      continue;
    }
    if (!/[A-Za-z0-9_]/.test(before) || coded[i + 1] === READ_AS) continue;
    let to = i + 1;
    for (let n = 0; to < coded.length && coded[to] !== "\n" && (coded[to] !== READ_AS || ++n <= CODES_READ); to++);
    without(i + 1, to);
  }
  return hits;
}

export function redactSecrets(text: string, replace: (word: string) => string = () => SECRET_MARKER): string {
  let out = "", done = 0;
  const hits = pastCodes(text).sort((a, b) => a[0] - b[0]);
  for (let i = 0; i < hits.length;) {
    // Those that share a character are hidden as one.
    let [from, to] = hits[i++];
    for (; i < hits.length && hits[i][0] < to; i++) to = Math.max(to, hits[i][1]);
    out += text.slice(done, from) + replace(text.slice(from, to));
    done = to;
  }
  return out + text.slice(done);
}
