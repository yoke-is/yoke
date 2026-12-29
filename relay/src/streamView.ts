// What a live stream's viewers are sent: a projection of the project's log built field by field from
// an allowlist, every free-text field passed through the redactor at the stream's level. Nothing else
// reads the log for a stream, so a field or event kind the log gains reaches viewers only once it is
// ruled on here.
//
// A stream reads the project as a member in no private channel would (`stream:<id>` is no one's id),
// never sees comments, memories, invites or email addresses, and gets an item it can't project as
// "withheld" rather than as it is.
import { type Event, GENERAL, HISTORY_FIELDS, PAGE_CHARS, type Page, type ProjectLog, TASK_FIELDS, TEXT_MAX } from "./projectLog";
import { type Level, type People, placeholder, redact } from "./redact";

/** What a withheld item says in place of its text. */
export const WITHHELD = "Not shown in the live stream";
/** The longest field the redactor is given, in UTF-16 units. On the fullest fields of this length its
 *  memory grew by 5 to 7 MB, about 100 times the field, and never shrinks, so a longer field is withheld
 *  whole instead. */
export const FIELD_MAX = TEXT_MAX;
/** Projected events kept per stream, and about how many characters of them; the one used longest
 *  ago goes first. A field may hold 64 KB, so the count alone would let a stream keep 64 MB. */
export const CACHE_EVENTS = 1000;
export const CACHE_CHARS = 4 * PAGE_CHARS;
/** How far back a viewer may read, in the log's events: as many as the cache keeps, so paging back
 *  and forth over them redacts each once while they fit its characters too (events of ordinary size
 *  do; long ones are redacted again). Older messages, events and task changes aren't sent. */
export const BACK_EVENTS = CACHE_EVENTS;
/** The board a viewer is sent: at most this many tasks, and about this many characters of them. */
export const FIT_TASKS = 1000;
export const FIT_CHARS = PAGE_CHARS;
/** Short texts (labels, names, statuses) repeat across a board: each is redacted once per stream. */
const MEMO_CHARS = 256;
const MEMO_MAX = 10_000;

/** A person in the project, as the room lists them. */
export interface Person {
  id: string;
  name: string;
  role?: string | null;
  photo?: string | null;
  online?: boolean;
}

/** What the room tells a stream each time: its level, its people now and the project's name. */
export interface Context {
  level: Level;
  host: Person;
  /** Everyone let in, the host among them or not. */
  members: Person[];
  project: string;
}

export interface StreamEvent {
  seq: number;
  at: number;
  kind: string;
  ref?: string;
  /** Present only for the host, the server, or below `full`: other people's ids aren't sent under Hide. */
  by?: string;
  agent?: string;
  data: Record<string, unknown>;
  withheld?: true;
}

type Fields = Record<string, unknown>;

class Withheld extends Error {}

/** A name as the redactor is given it: as text is, without Yoke's markers or the placeholder
 *  delimiters, which `hidden` takes out of the text it is matched in. */
const clean = (name: string) => hidden(name);

/** A name as names are compared: the Mac's `same_name` in src-tauri/src/redact.rs. */
const bare = (name: string) => name.trim().replace(/^@+/, "").trim().toLowerCase();

/** `bare` without accents or letter width, as names are matched in text. */
const plain = (name: string) => bare(name.normalize("NFKD").replace(/\p{M}/gu, "")).replace(/[łøđ]/g, (c) => ({ ł: "l", ø: "o", đ: "d" })[c]!);

/** What every id an import brought starts with, as `yoke-` in `yoke-1` and `yoke-2`; empty
 *  until two of them, not counting a task's own children, share it. */
function sharedPrefix(ids: Iterable<string>): string {
  const roots = new Set([...ids].map((id) => id.replace(/(?:\.\d+)+$/, "")));
  if (roots.size < 2) return "";
  const [first, ...rest] = roots;
  let n = first.length;
  for (const id of rest) while (!id.startsWith(first.slice(0, n))) n--;
  return first.slice(0, first.lastIndexOf("-", n - 1) + 1);
}

const words = (name: string) => plain(name).split(/[\s._-]+/).filter(Boolean);

/** The ids this server makes for tasks and channels: hex alone, which can't spell a name or a key. */
const MINTED = /^[tc]-[0-9a-f]{10}$/;

/** Statuses, kinds and link types the task trackers use, sent as they are: a member's name can be
 *  one of these words, and hiding it would hide every task's. */
const VOCABULARY = new Set([
  "open", "in_progress", "blocked", "deferred", "closed", "pinned", "hooked",
  "task", "bug", "feature", "epic", "chore", "decision", "message",
  "blocks", "related", "discovered-from", "parent-child", "tracks", "waits-for", "relates-to", "duplicates", "supersedes",
  GENERAL,
]);

/** How one stream, at one level and with one set of people, turns the log's values into a viewer's. */
export class Projection {
  private memo = new Map<string, string>();
  /** The names shown under Hide: the host's and the agents'. */
  private open: Set<string>;

  /** The ids `code` has let through, and those it hasn't. */
  private codes = new Map<string, boolean>();

  /** `key`: what makes this stream's aliases of message and request ids its own (see `alias`).
   *  `shared`: the prefix every imported id has, and the people without the handles that are part of
   *  it. Every id shows it, so in an id it says nothing of anyone; in text such a handle is hidden. */
  constructor(readonly level: Level, readonly host: string, readonly people: People, private key: readonly [bigint, bigint] = [0n, 0n], private shared: { prefix: string; people: People } = { prefix: "", people }) {
    this.open = new Set([people.host ?? "", ...people.agents].map(bare).filter(Boolean));
  }

  /** `value` as a viewer may read it, or a throw when it can't be. */
  text(value: unknown): string {
    if (typeof value !== "string") throw new Withheld("not text");
    if (value.length > FIELD_MAX) throw new Withheld("too long");
    const shown = hidden(value);
    if (this.level === "none" || !shown) return shown;
    const short = shown.length <= MEMO_CHARS;
    const known = short ? this.memo.get(shown) : undefined;
    if (known !== undefined) return known;
    const out = redact(shown, this.level, this.people);
    if (short) {
      if (this.memo.size >= MEMO_MAX) this.memo.clear();
      this.memo.set(shown, out);
    }
    return out;
  }

  /** A field that holds one name. Under Hide it is hidden whole unless it is the host's or a known
   *  agent's, as the Mac's `Redaction::name` does; `person` says it is someone other than the host,
   *  whatever they call themselves. */
  name(value: unknown, person = false): string {
    const said = this.text(value);
    if (this.level !== "full" || !(value as string).trim()) return said;
    return !person && this.open.has(bare(value as string)) ? said : placeholder("person", [...(value as string)].length);
  }

  /** A value of known shape, an id or a tracker's word, sent as it is: unless the redactor would
   *  hide some of it, as a key, a phone number or a person's name made into an id. Then the item
   *  holding it is withheld. Words joined by `_`, `-` or `.` are read apart too, so `dana_example`
   *  is a name. */
  code(value: unknown, ok: (v: unknown) => boolean): string {
    if (!ok(value)) throw new Withheld("bad shape");
    const v = value as string;
    if (this.level === "none" || VOCABULARY.has(v) || MINTED.test(v)) return v;
    let shows = this.codes.get(v);
    if (shows === undefined) {
      const clear = (s: string, people: People) => [s, s.replace(/[_.-]+/g, " ").trim()].every((t) => !t || redact(t, this.level, people) === t);
      const { prefix, people } = this.shared;
      shows = prefix && v.startsWith(prefix) ? clear(v, people) && clear(v.slice(prefix.length), this.people) : clear(v, this.people);
      if (this.codes.size >= MEMO_MAX) this.codes.clear();
      this.codes.set(v, shows);
    }
    if (!shows) throw new Withheld("hidden in a value");
    return v;
  }

  /** A message's or a request's id. Apps make these as long random strings, which the redactor
   *  takes for keys, so below `none` a viewer gets the same 16 hex digits for the same id instead,
   *  from a keyed hash: nothing of the id itself, whatever a member's app put in it. */
  alias(value: unknown): string {
    if (!REQUEST(value)) throw new Withheld("bad shape");
    if (this.level === "none") return value as string;
    return sipHash(this.key, new TextEncoder().encode(value as string)).toString(16).padStart(16, "0");
  }

  /** Someone's id, when the viewer may know it: under Hide only the host's and the server's are sent. */
  id(user: string): string | undefined {
    return this.level !== "full" || user === this.host || user === "server" ? user : undefined;
  }
}

/** Text without what is never shown outside the app: Yoke's `<!-- yoke:… -->` markers, a closing
 *  `Attached:` block of local paths, inline pictures, and the placeholder delimiters, so a
 *  placeholder can only come from the redactor. As the Mac's `shared_text` does for item links, with
 *  every pattern bounded so no text can make it take longer than its length allows. */
export function hidden(text: string): string {
  let out = text.replace(/[\uE000\uE001]/g, "");
  out = markers(out);
  out = attachments(out);
  out = out.replace(PICTURE, (_all, alt) => (alt === undefined ? "] [Image omitted]" : "[Image omitted]"));
  out = out.replace(/\b(?:yoke-image:|data:[^,\s]{0,1000};base64,)[^\s)]+/gi, "[Image omitted]");
  return out.trim();
}

/** An inline picture. Its address goes up to its closing bracket, past spaces, escaped
 *  characters, a quoted title and bracket pairs in it; one that never closes goes to the end of its line. Alt text that is long, or
 *  has a line break or a bracket in it, stays. Some branch always matches from an address on, so none
 *  of the text is read twice. */
const PICTURE = (() => {
  const rest = String.raw`[^()"\\\r\n]*(?:(?:\\[^\r\n]|"[^"\\\r\n]*(?:\\[^\r\n][^"\\\r\n]*)*"|\([^()\\\r\n]*(?:\\[^\r\n][^()\\\r\n]*)*\))[^()"\\\r\n]*)*\)`;
  const is = "(?:yoke-image:|data:)";
  return new RegExp(String.raw`(!\[[^\]\r\n]{0,1000})?\]\(\s*(?:<\s*${is}[^<>\\\r\n]*(?:\\[^\r\n][^<>\\\r\n]*)*>${rest}|${is}${rest}|<?\s*${is}[^\r\n]*)`, "gi");
})();

const MARKER = /<!--\s*yoke:[\s\S]*?(?:-->|$)/g;

/** Text without Yoke's markers. Taking one out can join the text around it into another, as in
 *  `<!-- <!-- yoke:a -->yoke:b -->`, so it looks again, a few times; text that still makes one after
 *  that is cut at it, so the time stays linear in the text. */
function markers(text: string): string {
  let out = text;
  for (let i = 0; i < 4; i++) {
    const next = out.replace(MARKER, "");
    if (next === out) return out;
    out = next;
  }
  const at = out.search(/<!--\s*yoke:/);
  return at < 0 ? out : out.slice(0, at);
}

/** SipHash-2-4 of `data` under the 128-bit `key`: a keyed hash, so a viewer who sees its output
 *  can't tell what went in, nor test a guess at it. */
export function sipHash(key: readonly [bigint, bigint], data: Uint8Array): bigint {
  const M = (1n << 64n) - 1n;
  const rotl = (x: bigint, b: bigint) => ((x << b) | (x >> (64n - b))) & M;
  let v0 = key[0] ^ 0x736f6d6570736575n;
  let v1 = key[1] ^ 0x646f72616e646f6dn;
  let v2 = key[0] ^ 0x6c7967656e657261n;
  let v3 = key[1] ^ 0x7465646279746573n;
  const round = () => {
    v0 = (v0 + v1) & M; v1 = rotl(v1, 13n) ^ v0; v0 = rotl(v0, 32n);
    v2 = (v2 + v3) & M; v3 = rotl(v3, 16n) ^ v2;
    v0 = (v0 + v3) & M; v3 = rotl(v3, 21n) ^ v0;
    v2 = (v2 + v1) & M; v1 = rotl(v1, 17n) ^ v2; v2 = rotl(v2, 32n);
  };
  const word = (at: number, len: number) => {
    let m = 0n;
    for (let j = len - 1; j >= 0; j--) m = (m << 8n) | BigInt(data[at + j]);
    return m;
  };
  const whole = data.length - (data.length % 8);
  const block = (m: bigint) => { v3 ^= m; round(); round(); v0 ^= m; };
  for (let at = 0; at < whole; at += 8) block(word(at, 8));
  block(word(whole, data.length - whole) | (BigInt(data.length & 0xff) << 56n));
  v2 ^= 0xffn;
  round(); round(); round(); round();
  return v0 ^ v1 ^ v2 ^ v3;
}

/** A line of a closing `Attached:` block that shows a picture, checked without backtracking. */
function picture(line: string): boolean {
  const l = line.toLowerCase();
  return l.startsWith("![") && l.endsWith(")") && (l.includes("](data:image/", 2) || l.includes("](yoke-image:", 2));
}

/** Text with a closing `Attached:` block (a line `Attached:` at the start or after a blank line, then
 *  `- /path` lines, then pictures, then nothing) replaced by "[Attachment omitted]". Read line by line
 *  from the end, since the regular expression for it backtracks without bound in JavaScript. */
function attachments(text: string): string {
  if (!text.includes("Attached:")) return text;
  const raw = text.split("\n");
  const lines = raw.map((l) => l.replace(/\r$/, ""));
  let i = lines.length - 1;
  let top = -1;
  for (; i >= 0; i--) {
    const item = lines[i].trim();
    if (!item) continue;
    if (top < 0 && picture(item)) continue;
    if (!item.startsWith("- /") || item.length < 4) break;
    top = i;
  }
  // The heading, then the first path right under it at the start of its line, then the rest.
  if (top < 0 || i < 0 || top !== i + 1 || lines[i] !== "Attached:" || !lines[top].startsWith("- /")) return text;
  if (i === 0) return "[Attachment omitted]";
  if (i < 2 || lines[i - 1] !== "") return text;
  return `${raw.slice(0, i - 1).join("\n").replace(/\r$/, "")}\n\n[Attachment omitted]`;
}

const known = (ok: (v: unknown) => boolean) => (_p: Projection, v: unknown) => {
  if (!ok(v)) throw new Withheld("bad shape");
  return v;
};
/** A value of known shape that a person or an app chose, so it may hold anything: see `code`. */
const coded = (ok: (v: unknown) => boolean) => (p: Projection, v: unknown) => p.code(v, ok);
const alias = (p: Projection, v: unknown) => p.alias(v);
const free = (p: Projection, v: unknown) => p.text(v);
const nameOrNull = (p: Projection, v: unknown) => (v === null ? null : p.name(v));
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const isId = (v: unknown) => typeof v === "string" && ID.test(v);
/** A message's or a request's id, as the log takes it. */
const REQUEST = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(v);
const PHOTO = (v: unknown) => typeof v === "string" && /^https:\/\/[^\s\uE000\uE001]{1,2000}$/.test(v);
/** A role or a state: a word the server chose. */
const WORD = (v: unknown) => typeof v === "string" && /^[a-z_]{1,32}$/.test(v);
/** A tracker's word, as the log takes it: dependency types have hyphens. */
const TRACKER_WORD = (v: unknown) => typeof v === "string" && /^[a-z][a-z_-]{0,31}$/.test(v);

type Rule = ((p: Projection, v: unknown) => unknown) | null;

/** Each field a task can have, and what a viewer gets of it. `null`: never sent. A field missing
 *  here isn't sent either, and the test that every field the log writes is ruled on fails. */
export const TASK_RULES: Record<string, Rule> = {
  id: coded(isId),
  seq: known(Number.isSafeInteger),
  title: free,
  description: free,
  status: coded(TASK_FIELDS.status),
  issue_type: coded(TASK_FIELDS.issue_type),
  priority: known(TASK_FIELDS.priority),
  assignee: nameOrNull,
  labels: (p, v) => {
    if (!Array.isArray(v)) throw new Withheld("bad shape");
    return v.map((l) => p.text(l));
  },
  parent: (p, v) => (v === null ? null : coded(TASK_FIELDS.parent)(p, v)),
  dependencies: (p, v) => {
    if (!TASK_FIELDS.dependencies(v)) throw new Withheld("bad shape");
    return (v as { depends_on_id: string; type: string }[]).map((d) => ({ depends_on_id: p.code(d.depends_on_id, isId), type: p.code(d.type, TRACKER_WORD) }));
  },
  design: null,
  notes: null,
  acceptance_criteria: null,
  external_ref: null,
  due_at: known(TASK_FIELDS.due_at),
  close_reason: null,
  defer_until: known(TASK_FIELDS.defer_until),
  metadata: null,
  created_at: known(HISTORY_FIELDS.created_at),
  // An agent's name, a person's id, or a name a tracker kept.
  created_by: (p, v) => (typeof v === "string" && /^user_\w+$/.test(v) ? p.id(v) ?? null : nameOrNull(p, v)),
  updated_at: known(HISTORY_FIELDS.updated_at),
  started_at: known(HISTORY_FIELDS.started_at),
  closed_at: known(HISTORY_FIELDS.closed_at),
};

/** The task fields `fields` names that `TASK_RULES` doesn't rule on. */
export function unruled(fields: string[]): string[] {
  return fields.filter((f) => !Object.hasOwn(TASK_RULES, f));
}

/** A task, or a task event's changes, with each field as its rule says. A field nobody ruled on is
 *  left out, and named in the log. */
function fields(p: Projection, task: Fields): Fields {
  const out: Fields = {};
  for (const [k, v] of Object.entries(task)) {
    if (!Object.hasOwn(TASK_RULES, k)) {
      console.warn(`stream: task field ${k} isn't ruled on, so it isn't sent`);
      continue;
    }
    const rule = TASK_RULES[k];
    if (rule) out[k] = rule(p, v);
  }
  return out;
}

/** A task as a viewer sees it, or a withheld one in its place. */
export function projectTask(p: Projection, task: Fields): Fields {
  try {
    return fields(p, task);
  } catch (e) {
    failed("task", e);
    return { ...(shown(p, task.id) && { id: task.id }), ...(Number.isSafeInteger(task.seq) && { seq: task.seq }), title: WITHHELD, withheld: true };
  }
}

/** A channel the stream can read, without who it is for. */
export function projectChannel(p: Projection, c: { id: string; name: string; agents: string[] | null }): Fields {
  try {
    return { id: p.code(c.id, isId), name: p.text(c.name), agents: c.agents && c.agents.map((a) => p.name(a)) };
  } catch (e) {
    failed("channel", e);
    return { id: shown(p, c.id) ? c.id : "", name: WITHHELD, agents: [], withheld: true };
  }
}

/** Someone in the project: under Hide, without their id unless they are the host, and without a photo.
 *  Never their email. */
export function projectMember(p: Projection, m: Person): Fields {
  try {
    const id = p.id(m.id);
    return {
      ...(id && { id }),
      name: p.name(m.name, m.id !== p.host),
      role: m.role == null ? null : known(WORD)(p, m.role),
      ...(m.online !== undefined && { online: m.online === true }),
      ...(p.level !== "full" && PHOTO(m.photo) && { photo: m.photo }),
    };
  } catch (e) {
    failed("member", e);
    return { name: WITHHELD, role: null, withheld: true };
  }
}

/** Whether an id may be sent with the item it names withheld. */
function shown(p: Projection, id: unknown): boolean {
  try {
    p.code(id, isId);
    return true;
  } catch {
    return false;
  }
}

/** Event kinds and what a viewer gets of each. `null`: never sent, as a comment, a memory, the
 *  email domains that may join, or a channel's leaving, which only the one who left is told. A
 *  kind missing here is withheld. */
export const EVENT_RULES: Record<string, ((p: Projection, e: Event) => Fields) | null> = {
  message: (p, { data }) => {
    const to = data.to as { member?: string; agent?: string } | undefined;
    const member = to && typeof to.member === "string" ? p.id(to.member) : undefined;
    return {
      id: alias(p, data.id),
      text: p.text(data.text),
      ...(data.re !== undefined && { re: alias(p, data.re) }),
      ...(to && { to: { ...(member && { member }), agent: p.name(to.agent) } }),
    };
  },
  request: (p, { data }) => ({ id: alias(p, data.id), state: known(WORD)(p, data.state) }),
  // A message its writer deleted: its event is gone from the log, and this names only its id.
  message_deleted: (p, { data }) => ({ id: alias(p, data.id) }),
  channel: (p, { data }) => ({ name: p.text(data.name), agents: data.agents === null ? null : (data.agents as unknown[]).map((a) => p.name(a)) }),
  project: (p, { data }) => ({ name: p.text(data.name) }),
  member: (p, { ref, data }) => ({ role: data.role === null ? null : known(WORD)(p, data.role), ...(data.name !== undefined && { name: p.name(data.name, ref !== p.host) }) }),
  task: (p, { data }) => fields(p, data),
  // The viewer's own stream started, changed, paused or ended (`StreamView` sends no other's). Its id,
  // the ref, isn't sent.
  stream: (p, { data }) => ({
    visibility: known((v) => v === "anyone" || v === "members" || v === "domain")(p, data.visibility),
    hide: known((v) => typeof v === "boolean")(p, data.hide),
    state: known((v) => v === "live" || v === "paused" || v === "ended")(p, data.state),
  }),
  comment: null,
  domain: null,
  memory: null,
  channel_left: null,
  // Who took, finished or lost a task names their node and account; any change it makes to the
  // task is sent as a task event.
  "lease.taken": null,
  "lease.takeover": null,
  "lease.done": null,
  "lease.ended": null,
  // That someone pressed Stop on the task's work, and how it ended, which no task event says.
  stop: (p, { data }) => ({ outcome: data.outcome == null ? null : known(WORD)(p, data.outcome) }),
  "stop.lifted": () => ({}),
};

/** An event as a viewer sees it, or null for a kind no viewer is sent. A kind not ruled on, and one
 *  that fails, is sent withheld: its number and time, so the viewer knows something happened. */
export function projectEvent(p: Projection, e: Event): StreamEvent | null {
  const withheld = (): StreamEvent => ({ seq: e.seq, at: e.at, kind: e.kind, data: {}, withheld: true });
  if (!Object.hasOwn(EVENT_RULES, e.kind)) {
    console.warn(`stream: event kind ${e.kind} isn't ruled on, so it is withheld`);
    return withheld();
  }
  const rule = EVENT_RULES[e.kind];
  if (!rule) return null;
  try {
    const data = rule(p, e);
    // A member event is about someone: their id is its ref.
    const ref = e.kind === "member" ? p.id(e.ref) : e.kind === "stream" ? undefined : p.code(e.ref, isId);
    const by = p.id(e.by);
    return { seq: e.seq, at: e.at, kind: e.kind, ...(ref && { ref }), ...(by && { by }), ...(e.agent !== undefined && { agent: p.name(e.agent) }), data };
  } catch (err) {
    failed(`event ${e.kind}`, err);
    return withheld();
  }
}

/** Says in the Worker's log that an item was withheld, never with its text. */
function failed(what: string, e: unknown) {
  console.error(`stream: ${what} withheld (${e instanceof Withheld ? e.message : e instanceof Error ? e.name : "error"})`);
}

/** One stream's view of a project: the reads it answers and the events it sends, each projected once
 *  per stream while its level and people stay as they are. */
export class StreamView {
  readonly user: string;
  private named = { seq: 0, people: new Set<string>(), imported: new Set<string>(), agents: new Set<string>(), ids: new Set<string>() };
  /** The prefix every imported task's id shares. */
  private prefix = "";
  private key = "";
  private projection: Projection | null = null;
  private events = new Map<number, { event: StreamEvent | null; chars: number }>();
  private eventChars = 0;
  private tasksSeen = new Map<string, { seq: number; task: Fields }>();

  /** The key of this stream's aliases: from the log's own secret, which no viewer is sent, and the
   *  stream's id, which every viewer has. The same for every read of the stream, also after a
   *  restart, and another stream's differ. */
  private aliasKey: readonly [bigint, bigint];

  constructor(private log: ProjectLog, readonly stream: string) {
    this.user = `stream:${stream}`;
    const s = new DataView(log.secret("stream-alias").buffer);
    const root = [s.getBigUint64(0, true), s.getBigUint64(8, true)] as const;
    const from = (n: string) => sipHash(root, new TextEncoder().encode(`${n}:${stream}`));
    this.aliasKey = [from("k0"), from("k1")];
  }

  /** The projection for `ctx`, a fresh one, with nothing cached, once its level, its people or a
   *  channel's people have changed. */
  private at(ctx: Context): Projection {
    const more = this.log.named(this.named.seq);
    this.named.seq = more.seq;
    more.people.forEach((n) => this.named.people.add(n));
    more.imported.forEach((n) => this.named.imported.add(n));
    more.agents.forEach((a) => this.named.agents.add(a));
    more.ids.forEach((id) => this.named.ids.add(id));
    if (more.ids.length) this.prefix = sharedPrefix(this.named.ids);
    // Kept once seen, so a name someone has since changed stays hidden.
    for (const m of ctx.members) if (m.id !== ctx.host.id) this.named.people.add(m.name);
    // An import's names don't say which are agents. One the creator named is, so the words of its
    // name stay in view. One with no space is a handle, a person's or an agent's, so it is hidden
    // only whole, however its words are joined: `yoke-old` hides `yoke old`, but neither `yoke` nor a
    // project id that starts with it, and `first.last` hides that full name in the same spelling. One that is
    // the host's first name or handle is the host's own, under another tracker's name.
    const agents = new Set([...this.named.agents].map(plain));
    const inPrefix = (n: string) => !/\s/.test(n) && ` ${words(this.prefix).join(" ")} `.includes(` ${words(n).join(" ")} `);
    const hostWords = plain(clean(ctx.host.name)).split(/\s+/).filter(Boolean);
    const hostForms = new Set([hostWords[0] ?? "", hostWords.join("-")].filter(Boolean));
    const imported = [...this.named.imported].map(clean).filter((n) => n && !agents.has(plain(n)) && !hostForms.has(plain(n)));
    const others = new Set([...[...this.named.people].map(clean), ...imported.filter((n) => /\s/.test(n))]);
    others.delete(clean(ctx.host.name));
    others.delete("");
    const whole = new Set(imported.filter((n) => !/\s/.test(n)));
    const people: People = { host: clean(ctx.host.name), names: [...others].sort(), agents: [...this.named.agents].map(clean).filter(Boolean).sort(), whole: [...whole].sort() };
    const rooms = this.log.channels(ctx.host.id).map((c) => [c.id, c.people]);
    const shared = { prefix: this.prefix, people: { ...people, whole: people.whole!.filter((n) => !inPrefix(n)) } };
    const key = JSON.stringify([ctx.level, ctx.host.id, people, this.prefix, rooms]);
    if (key !== this.key || !this.projection) {
      this.key = key;
      this.projection = new Projection(ctx.level, ctx.host.id, people, this.aliasKey, shared);
      this.events.clear();
      this.eventChars = 0;
      this.tasksSeen.clear();
    }
    return this.projection;
  }

  private event(p: Projection, e: Event): StreamEvent | null {
    // Another stream's change would read as this one's.
    if (e.kind === "stream" && e.ref !== this.stream) return null;
    let seen = this.events.get(e.seq);
    if (seen) this.events.delete(e.seq);
    else {
      const event = projectEvent(p, e);
      // UTF-16 units of the event as it is sent: about what it holds, not its exact memory.
      seen = { event, chars: event ? JSON.stringify(event).length : 0 };
      this.eventChars += seen.chars;
    }
    // The map keeps the order of use: the one used longest ago goes first.
    this.events.set(e.seq, seen);
    while (this.events.size > CACHE_EVENTS || this.eventChars > CACHE_CHARS) {
      const [oldest, { chars }] = this.events.entries().next().value!;
      this.events.delete(oldest);
      this.eventChars -= chars;
    }
    return seen.event;
  }

  /** The newest event a viewer may no longer read. */
  private floor(): number {
    return Math.max(0, this.log.head() - BACK_EVENTS);
  }

  private task(p: Projection, task: Fields & { id?: unknown; seq?: unknown }): Fields {
    const id = String(task.id);
    const seen = this.tasksSeen.get(id);
    if (seen && seen.seq === task.seq) return seen.task;
    const out = projectTask(p, task);
    if (this.tasksSeen.size >= FIT_TASKS * 4) this.tasksSeen.clear();
    this.tasksSeen.set(id, { seq: task.seq as number, task: out });
    return out;
  }

  /** The project's name. */
  project(ctx: Context): { name: string } {
    const p = this.at(ctx);
    try {
      return { name: p.text(ctx.project) };
    } catch (e) {
      failed("project name", e);
      return { name: WITHHELD };
    }
  }

  /** The board, fitted: tasks still open first, then the latest closed, as many as fit. `omitted`
   *  says how many were left out. */
  tasks(ctx: Context): { tasks: Fields[]; comments: Record<string, number>; omitted: number; seq: number } {
    const p = this.at(ctx);
    const all = this.log.tasks();
    const closed = (t: Fields) => t.status === "closed";
    const order = [...all.keys()].sort((a, b) => {
      const [x, y] = [all[a], all[b]];
      if (closed(x) !== closed(y)) return closed(x) ? 1 : -1;
      return closed(x) ? String(y.closed_at ?? "").localeCompare(String(x.closed_at ?? "")) : a - b;
    });
    const kept = new Map<number, Fields>();
    let chars = 0;
    for (const i of order) {
      if (kept.size >= FIT_TASKS || chars >= FIT_CHARS) break;
      const task = this.task(p, all[i]);
      chars += JSON.stringify(task).length;
      kept.set(i, task);
    }
    const counts = this.log.commentCounts();
    const tasks = [...kept.keys()].sort((a, b) => a - b).map((i) => kept.get(i)!);
    const comments = Object.fromEntries(tasks.filter((t) => typeof t.id === "string" && counts[t.id as string]).map((t) => [t.id, counts[t.id as string]]));
    return { tasks, comments, omitted: all.length - kept.size, seq: this.log.head() };
  }

  /** One task with its changes, without its comments, which only their count stands for. Changes
   *  older than a viewer may read are left out, and `earlier` says how many. */
  taskWithChanges(ctx: Context, id: string): { task: Fields; changes: StreamEvent[]; earlier: number; comments: number } {
    const p = this.at(ctx);
    const { task, changes, comments } = this.log.task(id);
    const floor = this.floor();
    const recent = changes.filter((e) => e.seq > floor);
    return {
      task: this.task(p, task),
      changes: recent.map((e) => this.event(p, e)).filter((e): e is StreamEvent => e !== null),
      earlier: changes.length - recent.length,
      comments: comments.length,
    };
  }

  /** The channels anyone let in can read. */
  channels(ctx: Context): { channels: Fields[]; seq: number } {
    const p = this.at(ctx);
    return { channels: this.log.channels(this.user).map((c) => projectChannel(p, c)), seq: this.log.head() };
  }

  /** A channel's messages before `before`, as `ProjectLog.messages` pages them, back to the oldest a
   *  viewer may read. A private channel is refused as one that doesn't exist. */
  messages(ctx: Context, channel: string, before: number): { messages: StreamEvent[]; more: boolean } {
    const p = this.at(ctx);
    const floor = this.floor();
    const page = this.log.messages(this.user, channel, before);
    const messages = page.messages.filter((e) => e.seq > floor);
    const more = page.more && messages.length === page.messages.length && (messages[0]?.seq ?? 0) > floor + 1;
    return { messages: messages.map((e) => this.event(p, e)).filter((e): e is StreamEvent => e !== null), more };
  }

  /** Everyone let in, the host first. */
  members(ctx: Context): { host?: string; members: Fields[]; seq: number } {
    const p = this.at(ctx);
    const host = ctx.members.find((m) => m.id === ctx.host.id) ?? ctx.host;
    const rest = ctx.members.filter((m) => m.id !== ctx.host.id);
    return { host: ctx.host.id, members: [host, ...rest].map((m) => projectMember(p, m)), seq: this.log.head() };
  }

  /** What happened after `since` that the stream may see, projected, in the log's pages, from no
   *  further back than a viewer may read. `truncated` says events after `since` were left out, so a
   *  viewer that kept state from then reads the board, channels and people again. It does so too when
   *  `level` isn't the one its state was read at: ids are aliases below `none`, so what it holds from
   *  another level doesn't match what is sent now. A `stream` event tells it of a change as it happens. */
  since(ctx: Context, since: number): Omit<Page, "events"> & { events: StreamEvent[]; level: Level; truncated?: true } {
    const p = this.at(ctx);
    const floor = this.floor();
    const page = this.log.since(this.user, Math.max(since, floor));
    const events = page.events.map((e) => this.event(p, e)).filter((e): e is StreamEvent => e !== null);
    return { ...page, events, level: ctx.level, ...(since < floor && { truncated: true as const }) };
  }

  /** An event as it happens, projected for this stream, or null when the stream isn't sent it. */
  live(ctx: Context, e: Event): StreamEvent | null {
    const p = this.at(ctx);
    if (!this.log.reader(this.user)(e)) return null;
    return this.event(p, e);
  }
}
