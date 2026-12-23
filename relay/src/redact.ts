// The redactor for live streams: the Mac's own src-tauri/src/redact.rs, compiled to WebAssembly
// (redact-wasm/, built into src/redact.wasm by `npm run build:redact`), so the server hides exactly
// what the Mac hides, with Rust's linear-time regex engine. Text a member or agent writes can't
// make a match take longer than its length allows.
import compiled from "./redact.wasm";

/** The placeholder delimiters. Source text never keeps them, so a placeholder can't be forged. */
export const OPEN = "\uE000";
export const CLOSE = "\uE001";

/** What a span is, in precedence order: overlapping spans merge to the earliest kind. */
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

/** The letter a placeholder carries for `kind`. */
export function letter(kind: Kind): string {
  return LETTERS[kind];
}

/** How much is hidden: `floor` is what no outside audience ever gets; `full` adds every other kind. */
export type Level = "none" | "floor" | "full";

/** The people the project knows by name. `names` are hidden at `full`, and `whole` too, however
 *  their words are joined but never by one word alone; the host's and the agents' are not. */
export interface People {
  host?: string | null;
  names: string[];
  agents: string[];
  whole?: string[];
}

/** A hidden part of the text, in UTF-16 offsets. */
export interface Span {
  start: number;
  end: number;
  kind: Kind;
}

/** The placeholder for `count` hidden characters of `kind`, its length rounded up to a multiple of
 *  4 between 4 and 48, so a blur doesn't tell a 4-digit PIN from a 6-digit one. */
export function placeholder(kind: Kind, count: number): string {
  const len = Math.min(48, Math.max(4, Math.ceil(count / 4) * 4));
  return `${OPEN}${letter(kind)}${len}${CLOSE}`;
}

interface Exports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  free(ptr: number, len: number): void;
  call(ptr: number, len: number): bigint;
}

let instance: Exports | null = null;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function ask<T>(request: object): T {
  const wasm = (instance ??= new WebAssembly.Instance(compiled, {}).exports as unknown as Exports);
  try {
    const input = encoder.encode(JSON.stringify(request));
    const at = wasm.alloc(input.length);
    new Uint8Array(wasm.memory.buffer, at, input.length).set(input);
    const packed = wasm.call(at, input.length);
    const out = Number(packed >> 32n);
    const len = Number(packed & 0xffffffffn);
    const answer = JSON.parse(decoder.decode(new Uint8Array(wasm.memory.buffer, out, len)));
    wasm.free(out, len);
    if (answer.error) throw new Error(`redact: ${answer.error}`);
    return answer as T;
  } catch (e) {
    // A trap can leave the module's memory half-changed: the next call starts a fresh one.
    instance = null;
    throw e;
  }
}

// A lone UTF-16 surrogate has no UTF-8 form, so it can't reach Rust: each becomes U+FFFD, as
// TextEncoder would make it. That keeps the length, so span offsets still index the original text.
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const whole = (s: string) => s.replace(LONE, "\uFFFD");

const who = (people: People) => ({
  host: people.host == null ? null : whole(people.host),
  names: people.names.map(whole),
  agents: people.agents.map(whole),
  whole: (people.whole ?? []).map(whole),
});

/** `text` with every span at `level` replaced by its placeholder, and the placeholder delimiters
 *  dropped from everything else. */
export function redact(text: string, level: Level, people: People): string {
  return ask<{ text: string }>({ op: "redact", text: whole(text), level, people: who(people) }).text;
}

/** Sorted, non-overlapping spans of `text` to hide at `level`. */
export function spans(text: string, level: Level, people: People): Span[] {
  const found = ask<{ spans: [number, number, Kind][] }>({ op: "spans", text: whole(text), level, people: who(people) }).spans;
  return found.map(([start, end, kind]) => ({ start, end, kind }));
}
