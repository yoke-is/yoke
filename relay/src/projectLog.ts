// A project's log on the server: the one copy of its tasks, chat and requests, written only here. Every change is a
// numbered event, stored in the same transaction as what it changed, so a client that says the last
// number it saw is sent exactly what it missed.

import { AgentOutputs, type OutputOf } from "./agentOutput";
import { Leases, type LeaseEnv, type LeaseKind, type Lease, type Node, type Outcome } from "./leases";

/** A refusal a client is told: its code and HTTP status. */
export class Refused extends Error {
  /** `task`: which of the tasks sent was refused, or the key of which memory. */
  constructor(readonly code: string, readonly status: number, readonly task?: string) {
    super(code);
  }
}

/** Who a write is from: a person, checked by the room, and which of their own agents did it, as they say. */
export interface Author { user: string; agent?: string }

export interface Event {
  seq: number;
  at: number;
  by: string;
  agent?: string;
  kind: string;
  /** What the event is about: a task's id, a memory's key, or the channel's for what happens in one. */
  ref: string;
  data: Record<string, unknown>;
}

export interface Page {
  events: Event[];
  /** The last number this page covers: ask for what came after it. */
  seq: number;
  more: boolean;
}

export interface Answer { status: number; body: unknown }

export interface LogEnv extends LeaseEnv {
  /** Days a request's id is remembered, so sending it again doesn't run it twice. */
  PROJECT_ID_DAYS?: string;
  /** Days a request to an agent waits to be taken before it expires, and has once taken to be done
   *  before it ends unconfirmed. */
  PROJECT_REQUEST_DAYS?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const ID_DAYS = 14;
export const REQUEST_DAYS = 7;
/** A page ends at whichever comes first. */
export const PAGE_EVENTS = 500;
export const PAGE_CHARS = 1024 * 1024;
export const IMPORT_MAX = 200;
/** Where an import's read-back cursor moves from its tasks' rows on to its memories': past any task's row. */
const MEMORY_PAGES = 2 ** 40;
export const TEXT_MAX = 64 * 1024;
export const CHANNELS_MAX = 50;
export const MESSAGES_PAGE = 100;
/** The channel every project has. It is for everyone and isn't stored. */
export const GENERAL = "general";

/** A channel: the agents it holds, or null for every agent; the people it is for, besides the
 *  project's creator, or null for everyone let in. */
export interface Channel { id: string; name: string; agents: string[] | null; people: string[] | null }

/** A whole or part number of days from a setting, or `fallback` when it is unset or not one. */
export function days(setting: string | undefined, fallback: number): number {
  const n = Number(setting);
  return (setting && Number.isFinite(n) && n > 0 ? n : fallback) * DAY_MS;
}

/** How long a request waits and how long ids are kept, in ms. A request lives at most twice the wait
 *  (waiting, then taken), and its id is kept at least that long: were one forgotten first, a late
 *  resend would run a request that had already expired or may have run. */
export function limits(env: LogEnv): { wait: number; ids: number } {
  const wait = days(env.PROJECT_REQUEST_DAYS, REQUEST_DAYS);
  const ids = days(env.PROJECT_ID_DAYS, ID_DAYS);
  return { wait, ids: ids > 2 * wait ? ids : 2 * wait };
}

/** Where a request to an agent is. It waits until the agent's owner's Mac takes it, or it expires or is
 *  cancelled. `unconfirmed`: taken by someone since removed, or taken and not done within the wait,
 *  so nobody can say whether it ran. */
export type RequestState = "waiting" | "taken" | "done" | "cancelled" | "expired" | "unconfirmed";
type RequestRow = { id: string; seq: number; channel: string; by: string; member: string; agent: string; at: number; taken: number | null; state: RequestState; reason: string | null };

type Fields = Record<string, unknown>;
const text = (max: number, min = 0) => (v: unknown) => typeof v === "string" && v.length <= max && v.trim().length >= min;
const matches = (re: RegExp) => (v: unknown) => typeof v === "string" && re.test(v);
const orNull = (ok: (v: unknown) => boolean) => (v: unknown) => v === null || ok(v);
const list = (max: number, ok: (v: unknown) => boolean) => (v: unknown) => Array.isArray(v) && v.length <= max && v.every(ok);

const REQUEST_ID = matches(/^[A-Za-z0-9_-]{16,64}$/);
const TASK_ID = matches(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const WORD = matches(/^[a-z][a-z_-]{0,31}$/);
/** UTC to the second, as bd writes it: bd rounds anything finer, and its copy would then read as changed. */
const TIME = (v: unknown) => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(v) && Number.isFinite(Date.parse(v));
const NAME = text(100, 1);
const MEMBER = matches(/^user_\w+$/);
/** The author of what the server does by itself. No one signs in as it. */
const SERVER: Author = { user: "server" };

/** What a person or agent may set on a task. The names are the task tracker's, so boards read both alike. */
export const TASK_FIELDS: Record<string, (v: unknown) => boolean> = {
  title: text(500, 1),
  description: text(TEXT_MAX),
  status: WORD,
  issue_type: WORD,
  priority: (v) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 4,
  assignee: orNull(NAME),
  labels: list(50, NAME),
  parent: orNull(TASK_ID),
  // `parent` alone says which epic a task is in.
  dependencies: list(200, (d) => !!d && typeof d === "object" && Object.keys(d).length === 2 && TASK_ID((d as Fields).depends_on_id) && WORD((d as Fields).type) && (d as Fields).type !== "parent-child"),
  design: text(TEXT_MAX),
  notes: text(TEXT_MAX),
  acceptance_criteria: text(TEXT_MAX),
  external_ref: orNull(text(500)),
  due_at: orNull(TIME),
  close_reason: orNull(text(TEXT_MAX)),
  defer_until: orNull(TIME),
  metadata: (v) => !!v && typeof v === "object" && !Array.isArray(v) && JSON.stringify(v).length <= 16 * 1024,
};
/** What only an import may set: the server writes these itself otherwise. */
export const HISTORY_FIELDS: typeof TASK_FIELDS = {
  created_at: TIME,
  created_by: orNull(NAME),
  updated_at: TIME,
  started_at: orNull(TIME),
  closed_at: orNull(TIME),
};
/** Trackers hold comments with pictures written into them, so an old one may be longer than a new one. */
const OLD_COMMENT: typeof TASK_FIELDS = { author: text(100), text: text(1024 * 1024), created_at: TIME };
const CHANNEL_FIELDS: typeof TASK_FIELDS = {
  name: text(40, 1),
  agents: orNull(list(50, NAME)),
  people: orNull(list(200, MEMBER)),
};
/** What agents are to remember about the project. The limits are within bd's own, whose copy must take every one. */
const MEMORY_FIELDS: typeof TASK_FIELDS = {
  key: (v) => text(200, 1)(v) && !/\p{Cc}/u.test(v as string),
  text: (v) => text(TEXT_MAX, 1)(v) && new TextEncoder().encode(v as string).length < TEXT_MAX,
};
/** What a node may say about a task, and what each takes. */
const FENCE = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0;
const NODE_FIELDS = {
  take: { task: TASK_ID, agent: NAME },
  finish: { task: TASK_ID, fence: FENCE },
  stopped: { task: TASK_ID, fence: FENCE, outcome: (v: unknown) => typeof v === "string" },
} satisfies Record<string, typeof TASK_FIELDS>;
export type NodeWork = keyof typeof NODE_FIELDS;
/** Events that belong to a channel, named in `ref`: only its readers see them. */
const IN_CHANNEL = new Set(["channel", "message", "message_deleted", "request"]);
const NEW_TASK = { description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], closed_at: null };

/** `body` with only known, well-formed fields, or a refusal naming the first that isn't. */
function checked(body: Fields, allowed: typeof TASK_FIELDS): Fields {
  for (const [k, v] of Object.entries(body)) {
    if (!Object.hasOwn(allowed, k) || !allowed[k](v)) throw new Refused(`bad_${Object.hasOwn(allowed, k) ? k : "field"}`, 400);
  }
  return body;
}

/** Everything the log keeps. Each table it makes is made here, so erasing the log drops every one. */
export const LOG_SCHEMA = `
    CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, by TEXT NOT NULL, agent TEXT, kind TEXT NOT NULL, ref TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS events_by_ref ON events (kind, ref, seq);
    CREATE TABLE IF NOT EXISTS request_ids (id TEXT PRIMARY KEY, by TEXT NOT NULL, at INTEGER NOT NULL, answer TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS request_ids_by_time ON request_ids (at);
    CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, task TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS import_tasks (id TEXT PRIMARY KEY, task TEXT NOT NULL, comments INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS memories (key TEXT PRIMARY KEY, seq INTEGER NOT NULL, text TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS import_memories (key TEXT PRIMARY KEY, text TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS import_run (id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, name TEXT NOT NULL, agents TEXT, people TEXT);
    CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, channel TEXT NOT NULL, by TEXT NOT NULL, member TEXT NOT NULL, agent TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'waiting', reason TEXT, taken INTEGER);
    CREATE INDEX IF NOT EXISTS requests_by_state ON requests (state, at);
    CREATE TABLE IF NOT EXISTS leases (task TEXT PRIMARY KEY, state TEXT NOT NULL, user TEXT NOT NULL, node TEXT NOT NULL, agent TEXT NOT NULL, requester TEXT NOT NULL, fence INTEGER NOT NULL, expires INTEGER NOT NULL, outcome TEXT);
    CREATE INDEX IF NOT EXISTS leases_by_expiry ON leases (state, expires);
    CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, value BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS outputs (id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, node TEXT NOT NULL, agent TEXT NOT NULL, channel TEXT, bytes INTEGER NOT NULL, at INTEGER NOT NULL, UNIQUE (user, node, agent));
    CREATE TABLE IF NOT EXISTS output_parts (id INTEGER PRIMARY KEY AUTOINCREMENT, output INTEGER NOT NULL, user TEXT NOT NULL, start INTEGER NOT NULL, size INTEGER NOT NULL, at INTEGER NOT NULL, data BLOB NOT NULL, UNIQUE (output, start));
    CREATE INDEX IF NOT EXISTS output_parts_by_user ON output_parts (user, id);
`;

/** The tables `LOG_SCHEMA` makes. */
export const logTables = () => [...LOG_SCHEMA.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)/gi)].map((m) => m[1]);

/** Erases a project's log: every table its schema makes goes, and the room's own tables stay. */
export function eraseLog(sql: SqlStorage) {
  for (const table of logTables()) sql.exec(`DROP TABLE IF EXISTS "${table}"`);
}

export class ProjectLog {
  private sql: SqlStorage;
  /** Events of the write under way, told to clients once it is stored. */
  private fresh: Event[] = [];
  private work: Leases;
  private output: AgentOutputs;

  /** `host` is the project's creator, who reads every channel. */
  constructor(private storage: DurableObjectStorage, private env: LogEnv, private host: string, private publish: (event: Event) => void) {
    this.sql = storage.sql;
    this.sql.exec(LOG_SCHEMA);
    this.output = new AgentOutputs(this.sql);
    this.work = new Leases(storage, env, (by, kind, task, data) => this.leased(by, kind, task, data));
    // When it was taken. A project log made before the column gets it, and what it holds taken has
    // the whole wait from now, since when it was taken wasn't kept.
    // Asked of the column itself, as room.ts does, since this runs on every wake.
    let has = true;
    try {
      this.sql.exec("SELECT taken FROM requests LIMIT 0");
    } catch {
      has = false;
    }
    if (!has) {
      storage.transactionSync(() => {
        this.sql.exec("ALTER TABLE requests ADD COLUMN taken INTEGER");
        this.sql.exec("UPDATE requests SET taken = ? WHERE state = 'taken'", Date.now());
      });
    }
  }

  /** 16 random bytes of this log's own under `name`, made the first time they are asked for and kept
   *  until the log is erased. Never sent to anyone. */
  secret(name: string): Uint8Array {
    const had = this.sql.exec<{ value: ArrayBuffer }>("SELECT value FROM secrets WHERE name = ?", name).toArray()[0];
    if (had) return new Uint8Array(had.value);
    const made = crypto.getRandomValues(new Uint8Array(16));
    this.sql.exec("INSERT INTO secrets (name, value) VALUES (?, ?)", name, made.buffer);
    return made;
  }

  /** The number of the newest event. */
  head(): number {
    return this.sql.exec<{ n: number }>("SELECT coalesce(max(seq), 0) AS n FROM events").one().n;
  }

  /** Runs a write once per request id: the same person sending the id again gets the first answer.
   *  An answer names what was written and never repeats its words, which are in the log alone. */
  once(author: Author, id: unknown, run: () => Answer): Answer {
    if (!REQUEST_ID(id)) throw new Refused("bad_id", 400);
    const now = Date.now();
    const forgotten = now - limits(this.env).ids;
    this.sql.exec("DELETE FROM request_ids WHERE at <= ?", forgotten);
    // A settled request stays listed as long after its take as one never taken does after its send.
    this.sql.exec("DELETE FROM requests WHERE coalesce(taken, at) <= ? AND state NOT IN ('waiting', 'taken')", forgotten);
    const prior = this.sql.exec<{ by: string; answer: string }>("SELECT by, answer FROM request_ids WHERE id = ?", id as string).toArray()[0];
    if (prior) {
      if (prior.by !== author.user) throw new Refused("id_used", 409);
      return JSON.parse(prior.answer);
    }
    return this.commit(() => {
      const a = run();
      this.sql.exec("INSERT INTO request_ids (id, by, at, answer) VALUES (?, ?, ?, ?)", id as string, author.user, now, JSON.stringify(a));
      return a;
    });
  }

  /** Stores all of a write or none of it, then tells clients its events. */
  private commit<T>(run: () => T): T {
    this.fresh = [];
    const result = this.storage.transactionSync(run);
    for (const event of this.fresh) this.publish(event);
    return result;
  }

  private append(author: Author, kind: string, ref: string, data: Fields): number {
    const at = Date.now();
    const { seq } = this.sql
      .exec<{ seq: number }>("INSERT INTO events (at, by, agent, kind, ref, data) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq", at, author.user, author.agent ?? null, kind, ref, JSON.stringify(data))
      .one();
    this.fresh.push({ seq, at, by: author.user, ...(author.agent && { agent: author.agent }), kind, ref, data });
    return seq;
  }

  /** The channels `user` can read: the one rule every read, replay and live event goes by. */
  channels(user: string): Channel[] {
    const stored = this.sql.exec<{ id: string; name: string; agents: string | null; people: string | null }>("SELECT * FROM channels ORDER BY rowid").toArray()
      .map((c): Channel => ({ id: c.id, name: c.name, agents: c.agents && JSON.parse(c.agents), people: c.people && JSON.parse(c.people) }));
    return [{ id: GENERAL, name: "General", agents: null, people: null }, ...stored]
      .filter((c) => !c.people || user === this.host || c.people.includes(user));
  }

  private channel(user: string, id: unknown): Channel {
    const found = this.channels(user).find((c) => c.id === id);
    // The same answer for a channel that doesn't exist and one they aren't in.
    if (!found) throw new Refused("no_channel", 404);
    return found;
  }

  /** Which events `user` may be sent, by the channels as they are now. */
  reader(user: string): (event: Event) => boolean {
    const mine = new Set(this.channels(user).map((c) => c.id));
    return (e) => e.kind === "channel_left" ? e.data.member === user : !IN_CHANNEL.has(e.kind) || mine.has(e.ref);
  }

  /** What happened after `since` that `user` may see, oldest first. */
  since(user: string, since: number): Page {
    const sees = this.reader(user);
    const page: Page = { events: [], seq: since, more: false };
    let chars = 0, read = 0;
    for (const row of this.sql.exec<Row>("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?", since, PAGE_EVENTS + 1)) {
      if (read++ === PAGE_EVENTS || chars >= PAGE_CHARS) {
        page.more = true;
        break;
      }
      chars += row.data.length;
      page.seq = row.seq;
      const event = eventOf(row);
      if (sees(event)) page.events.push(event);
    }
    return page;
  }

  /** A channel's messages before `before`, the newest of them, oldest first. */
  messages(user: string, channel: string, before: number): { messages: Event[]; more: boolean } {
    this.channel(user, channel);
    const rows = this.sql.exec<Row>("SELECT * FROM events WHERE kind = 'message' AND ref = ? AND seq < ? ORDER BY seq DESC LIMIT ?", channel, before, MESSAGES_PAGE + 1).toArray();
    return { messages: rows.slice(0, MESSAGES_PAGE).reverse().map(eventOf), more: rows.length > MESSAGES_PAGE };
  }

  /** Posts a message, whose id is its request's. One sent `to` an agent also waits for that agent's
   *  owner, who `canRun` says may run things here. */
  post(author: Author, id: string, body: Fields, canRun: (member: string) => boolean): Answer {
    const { channel = GENERAL, ...data } = body;
    const { id: ref, agents, people } = this.channel(author.user, channel);
    const to = data.to as { member: string; agent: string } | undefined;
    checked(data, {
      text: text(TEXT_MAX, 1),
      re: REQUEST_ID,
      to: (v) => !!v && typeof v === "object" && Object.keys(v).length === 2 && MEMBER((v as Fields).member) && NAME((v as Fields).agent),
    });
    if (data.text === undefined) throw new Refused("bad_text", 400);
    if (to) {
      if (!canRun(to.member) || (people && to.member !== this.host && !people.includes(to.member))) throw new Refused("no_agent", 409);
      if (agents && !agents.includes(to.agent)) throw new Refused("agent_not_in_channel", 409);
      // Taken long ago and still running: its id outlives the ids kept.
      if (this.sql.exec("SELECT 1 FROM requests WHERE id = ?", id).toArray().length) throw new Refused("id_used", 409);
    }
    const seq = this.append(author, "message", ref, { id, ...data });
    if (to) this.sql.exec("INSERT INTO requests (id, seq, channel, by, member, agent, at) VALUES (?, ?, ?, ?, ?, ?, ?)", id, seq, ref, author.user, to.member, to.agent, Date.now());
    return { status: 201, body: { id, seq } };
  }

  /** Deletes a message for whoever wrote it. Its event goes, words and all, so no page, replay or
   *  request holds it, and one naming only its id takes its place. An agent that hasn't taken it never
   *  will; one that has keeps what it was sent. */
  deleteMessage(author: Author, id: string, body: Fields): Answer {
    checked(body, {});
    const sees = this.reader(author.user);
    const about = this.sql.exec<Row>("SELECT * FROM events WHERE kind IN ('message', 'message_deleted') AND json_extract(data, '$.id') = ? ORDER BY seq DESC", id).toArray().filter((e) => sees(eventOf(e)));
    // The same answer for one that doesn't exist and one in a channel they aren't in.
    if (!about.length) throw new Refused("no_message", 404);
    const mine = about.filter((e) => e.by === author.user);
    if (!mine.length) throw new Refused("not_yours", 403);
    // Ids are forgotten in time, so several can have this one. They all go: clients drop every
    // message with the id once one is deleted, and couldn't ask again for the rest.
    const stored = mine.filter((e) => e.kind === "message");
    if (!stored.length) return { status: 200, body: { id, seq: mine[0].seq } };
    for (const e of stored) {
      for (const r of this.each("seq = ? AND state = 'waiting'", e.seq)) this.settle(author, r, "cancelled");
      this.sql.exec("DELETE FROM events WHERE seq = ?", e.seq);
    }
    const seqs = [...new Set(stored.map((e) => e.ref))].map((channel) => this.append(author, "message_deleted", channel, { id }));
    return { status: 200, body: { id, seq: seqs.at(-1)! } };
  }

  /** The requests `user` sent or whose agent is theirs, in channels they can read, each with its message. */
  requests(user: string): unknown[] {
    const sees = this.reader(user);
    const { wait } = limits(this.env);
    return this.sql
      .exec<RequestRow & { message: string }>("SELECT r.*, e.data AS message FROM requests r JOIN events e USING (seq) WHERE r.by = ?1 OR r.member = ?1 ORDER BY r.seq", user)
      .toArray()
      .filter((r) => sees({ kind: "request", ref: r.channel } as Event))
      .map(({ message, reason, member, agent, taken: _taken, ...r }) => ({ ...r, to: { member, agent }, text: JSON.parse(message).text, ...(reason && { reason }), ...(r.state === "waiting" && { expires: r.at + wait }) }));
  }

  private settle(author: Author, r: RequestRow, state: RequestState, reason?: string): number {
    if (state === "taken") this.sql.exec("UPDATE requests SET taken = ? WHERE id = ?", Date.now(), r.id);
    this.sql.exec("UPDATE requests SET state = ?, reason = ? WHERE id = ?", state, reason ?? null, r.id);
    return this.append(author, "request", r.channel, { id: r.id, state, ...(reason && { reason }) });
  }

  /** Takes, finishes or cancels a request. Only the agent's owner takes and finishes one; they or
   *  whoever sent it may cancel it while it waits, and once taken only the owner, whose Mac has it. */
  setRequest(author: Author, id: string, body: Fields): Answer {
    const { state } = checked(body, { state: (v) => v === "taken" || v === "done" || v === "cancelled" }) as { state?: RequestState };
    if (!state) throw new Refused("bad_state", 400);
    const r = this.sql.exec<RequestRow>("SELECT * FROM requests WHERE id = ?", id).toArray()[0];
    if (!r || !this.reader(author.user)({ kind: "request", ref: r.channel } as Event)) throw new Refused("no_request", 404);
    if (author.user !== r.member && !(state === "cancelled" && author.user === r.by)) throw new Refused("not_yours", 403);
    const from = state === "done" ? ["taken"] : state === "cancelled" && author.user === r.member ? ["waiting", "taken"] : ["waiting"];
    if (!from.includes(r.state)) throw new Refused(`request_${r.state}`, 409);
    return { status: 200, body: { id, seq: this.settle(author, r, state) } };
  }

  private each(where: string, ...args: (string | number)[]): RequestRow[] {
    return this.sql.exec<RequestRow>(`SELECT * FROM requests WHERE ${where} ORDER BY seq`, ...args).toArray();
  }

  /** Stop: what waits for the author's agents, or for `agent` alone, will not run. */
  stopRequests(author: Author, body: Fields): Answer {
    const { name } = checked(body, { name: NAME }) as { name?: string };
    const waiting = this.each("state = 'waiting' AND member = ?", author.user).filter((r) => name === undefined || r.agent === name);
    for (const r of waiting) this.settle(author, r, "expired", "stopped");
    return { status: 200, body: { expired: waiting.map((r) => r.id) } };
  }

  /** Expires what has waited too long, and ends as unconfirmed what was taken as long ago and
   *  never done: its Mac may have stopped before saying so. Neither is ever sent again. Tasks whose
   *  lease ran out go back to the board, and agents' output kept its time is deleted. */
  expire(now: number) {
    const since = now - limits(this.env).wait;
    const late = this.each("(state = 'waiting' AND at <= ?1) OR (state = 'taken' AND coalesce(taken, at) <= ?1)", since);
    if (late.length) this.commit(() => late.forEach((r) => this.settle(SERVER, r, r.state === "taken" ? "unconfirmed" : "expired", "time")));
    if ((this.work.next() ?? Infinity) <= now) this.commit(() => this.work.sweep());
    if (this.output.due() <= now) this.commit(() => this.output.expire(now));
  }

  /** When the oldest waiting or taken request, a task's lease, or a part of an agent's output runs out of time, or Infinity. */
  due(): number {
    const { at } = this.sql
      .exec<{ at: number | null }>("SELECT min(CASE state WHEN 'taken' THEN coalesce(taken, at) ELSE at END) AS at FROM requests WHERE state IN ('waiting', 'taken')")
      .one();
    return Math.min(at === null ? Infinity : at + limits(this.env).wait, this.work.next() ?? Infinity, this.output.due());
  }

  /** Adds a channel, or changes one its author can read and answers what it `was`, for an Undo. `members` is everyone in the project, those
   *  waiting for Admit included. */
  setChannel(author: Author, id: string | null, body: Fields, members: string[]): Answer {
    const changes = checked(body, CHANNEL_FIELDS) as Partial<Channel>;
    if (!Object.keys(changes).length) throw new Refused("no_change", 400);
    if (id === GENERAL) throw new Refused("general", 409);
    const was = id === null ? null : this.channel(author.user, id);
    if (!was && changes.name === undefined) throw new Refused("bad_name", 400);
    // Opening it would show everyone what was said in private.
    if (was?.people && changes.people === null) throw new Refused("private", 409);
    if (changes.people) {
      // Whoever makes or changes a private channel stays in it, so it never closes behind them.
      changes.people = [...new Set([...changes.people, author.user])].filter((p) => p !== this.host);
      if (changes.people.some((p) => !members.includes(p) && !was?.people?.includes(p))) throw new Refused("no_member", 409);
    }
    const now: Channel = { name: "", agents: null, people: null, ...was, ...changes, id: was?.id ?? `c-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}` };
    if (!was && this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM channels").one().n >= CHANNELS_MAX) throw new Refused("too_many_channels", 409);
    const json = (v: string[] | null) => v && JSON.stringify(v);
    this.sql.exec("INSERT INTO channels (id, name, agents, people) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (id) DO UPDATE SET name = ?2, agents = ?3, people = ?4", now.id, now.name, json(now.agents), json(now.people));
    const { id: ref, ...data } = now;
    const seq = this.append(author, "channel", ref, data);
    // Those who could read it and can't now are told only that it is gone for them.
    if (was && now.people) {
      for (const member of was.people ?? members) if (member !== this.host && !now.people.includes(member)) this.append(author, "channel_left", ref, { member });
    }
    return { status: was ? 200 : 201, body: { id: ref, seq, ...(was && { was }) } };
  }

  /** Runs a change to one of the project's live streams and, in the same transaction, records what
   *  it changed as a `stream` event every member reads, so no one learns from elsewhere that their
   *  project is shown outside it. */
  streamChange<T extends { event?: { id: string; data: Fields } }>(author: Author, run: () => T): T {
    return this.commit(() => {
      const answer = run();
      if (answer.event) this.append(author, "stream", answer.event.id, answer.event.data);
      return answer;
    });
  }

  /** The project is now called `name`, which the room keeps. */
  rename(author: Author, name: string): Answer {
    return { status: 200, body: { seq: this.append(author, "project", "name", { name }) } };
  }

  /** Removes a channel nothing was said in, which undoes adding it, and answers what it `was`. A deleted message was said: an
   *  agent that took it can still finish. */
  deleteChannel(author: Author, id: string, body: Fields, members: string[]): Answer {
    checked(body, {});
    if (id === GENERAL) throw new Refused("general", 409);
    const was = this.channel(author.user, id);
    if (this.sql.exec("SELECT 1 FROM events WHERE kind IN ('message', 'message_deleted') AND ref = ? LIMIT 1", id).toArray().length) throw new Refused("channel_used", 409);
    this.sql.exec("DELETE FROM channels WHERE id = ?", id);
    let seq = 0;
    for (const member of new Set([this.host, ...(was.people ?? members)])) seq = this.append(author, "channel_left", id, { member });
    return { status: 200, body: { id, seq, was } };
  }

  /** Records that someone's role in the project is now `role`, or that they are no longer let in; and
   *  a name they have taken since, so a live stream goes on hiding the one they had. */
  member(id: string, role: string | null, name: string | undefined) {
    this.commit(() => this.place(id, role, name));
  }

  /** The same for several people at once. */
  members(people: { id: string; role: string; name: string }[]) {
    this.commit(() => people.forEach((p) => this.place(p.id, p.role, p.name)));
  }

  private place(id: string, role: string | null, name: string | undefined) {
    const last = this.sql.exec<{ data: string }>("SELECT data FROM events WHERE kind = 'member' AND ref = ? ORDER BY seq DESC LIMIT 1", id).toArray()[0];
    const named = this.sql.exec<{ name: string }>("SELECT json_extract(data, '$.name') AS name FROM events WHERE kind = 'member' AND ref = ? AND json_extract(data, '$.name') IS NOT NULL ORDER BY seq DESC LIMIT 1", id).toArray()[0];
    if (last && JSON.parse(last.data).role === role && (!name || name === named?.name)) return;
    this.append(SERVER, "member", id, { role, ...(name && { name }) });
  }

  /** Everyone the log has a name for, by the last one it recorded. Deleting an account takes the
   *  person's name out of it (`forgetJoined`). */
  recorded(): { id: string; name: string }[] {
    // With max(), SQLite reads the other columns from the row that has it.
    return this.sql.exec<{ id: string; name: string; seq: number }>(
      "SELECT ref AS id, json_extract(data, '$.name') AS name, max(seq) AS seq FROM events WHERE kind = 'member' AND json_extract(data, '$.name') IS NOT NULL GROUP BY ref",
    ).toArray().map(({ id, name }) => ({ id, name }));
  }

  /** Records that the creator opened the project to `domain` at `role`, or closed it (`role` null),
   *  taking out the `removed` people it had let in. */
  domain(author: Author, domain: string, role: string | null, removed?: number) {
    this.commit(() => this.append(author, "domain", domain, { role, ...(removed !== undefined && { removed }) }));
  }

  /** Takes someone who is out of the project out of its channels, so coming back doesn't put them in
   *  again, and settles their requests: nothing they asked for starts, and nothing waits for them.
   *  What their Macs had taken goes back to the board, and what is kept of their agents' output is
   *  deleted, as they could no longer delete it. */
  forget(member: string) {
    this.commit(() => {
      for (const c of this.channels(this.host)) {
        if (c.people?.includes(member)) this.sql.exec("UPDATE channels SET people = ? WHERE id = ?", JSON.stringify(c.people.filter((p) => p !== member)), c.id);
      }
      for (const r of this.each("(state = 'waiting' AND by = ?1) OR (state IN ('waiting', 'taken') AND member = ?1)", member)) {
        this.settle(SERVER, r, r.state === "taken" ? "unconfirmed" : r.by === member ? "cancelled" : "expired", "removed");
      }
      this.work.removed({ user: member });
      this.output.forget(member);
    });
  }

  /** Who the events after `after` name: people, from each `member` event; whoever an import's tasks and
   *  comments name, who may be a person or an agent; and each agent the creator's own writes came
   *  from, asked or put in a channel. A task's creator and assignee count only from an import, whose
   *  tasks keep their tracker's ids and creators: elsewhere any member could make a word a name.
   *  Anyone can give a write an agent's name, so only the creator's say which names are agents, and
   *  one already in a channel they changed doesn't count. `ids` are the imported tasks'. `seq` is the newest event read. */
  named(after: number): { seq: number; people: string[]; imported: string[]; agents: string[]; ids: string[] } {
    const found = { seq: after, people: [] as string[], imported: [] as string[], agents: [] as string[], ids: [] as string[] };
    const rows = this.sql.exec<{ seq: number; ref: string; writer: string | null; made: number; agent: string | null; person: string | null; author: string | null; assignee: string | null; asked: string | null; held: string | null; before: string | null }>(
      `SELECT seq, ref, agent AS writer, kind = 'task' AND json_extract(data, '$.created_at') IS NOT NULL AS made, CASE by WHEN ?2 THEN agent END AS agent,
         CASE kind WHEN 'member' THEN json_extract(data, '$.name') END AS person,
         CASE kind WHEN 'task' THEN json_extract(data, '$.created_by') WHEN 'comment' THEN json_extract(data, '$.author') END AS author,
         CASE kind WHEN 'task' THEN json_extract(data, '$.assignee') END AS assignee,
         CASE WHEN by = ?2 AND kind = 'message' THEN json_extract(data, '$.to.agent') END AS asked,
         CASE WHEN by = ?2 AND kind = 'channel' THEN json_extract(data, '$.agents') END AS held,
         CASE WHEN by = ?2 AND kind = 'channel' THEN (SELECT json_extract(p.data, '$.agents') FROM events p WHERE p.kind = 'channel' AND p.ref = events.ref AND p.seq < events.seq ORDER BY p.seq DESC LIMIT 1) END AS before
       FROM events WHERE seq > ?1 AND (kind = 'member' OR (by = ?2 AND (agent IS NOT NULL OR kind IN ('task', 'comment', 'message', 'channel')))) ORDER BY seq`, after, this.host);
    for (const r of rows) {
      found.seq = r.seq;
      if (typeof r.person === "string") found.people.push(r.person);
      // A task made here has the id the server gave it, and its writer as its creator.
      const minted = /^t-[0-9a-f]{10}$/.test(r.ref);
      const here = r.made && minted && r.author === (r.writer ?? this.host);
      if (r.made && !minted) found.ids.push(r.ref);
      if (!here) for (const n of [r.author, r.made && r.assignee]) if (typeof n === "string") found.imported.push(n);
      const had = new Set(r.before ? JSON.parse(r.before) as string[] : []);
      const added = r.held ? (JSON.parse(r.held) as string[]).filter((a) => !had.has(a)) : [];
      for (const a of [r.agent, r.asked, ...added]) if (typeof a === "string") found.agents.push(a);
    }
    found.seq = Math.max(found.seq, this.head());
    return found;
  }

  tasks(): Fields[] {
    return this.sql.exec<{ seq: number; task: string }>("SELECT seq, task FROM tasks ORDER BY rowid").toArray().map(taskOf);
  }

  /** How many comments each task that has any has. */
  commentCounts(): Record<string, number> {
    return Object.fromEntries(this.sql.exec<{ ref: string; n: number }>("SELECT ref, count(*) AS n FROM events WHERE kind = 'comment' GROUP BY ref").toArray().map((r) => [r.ref, r.n]));
  }

  /** A task with its changes and comments, which live only in the log. */
  task(id: string): { task: Fields; changes: Event[]; comments: Event[] } {
    const about = (kind: string) => this.sql.exec<Row>("SELECT * FROM events WHERE kind = ? AND ref = ? ORDER BY seq", kind, id).toArray().map(eventOf);
    return { task: this.read(id), changes: about("task"), comments: about("comment") };
  }

  private read(id: string): Fields & { seq: number } {
    const row = this.sql.exec<{ seq: number; task: string }>("SELECT seq, task FROM tasks WHERE id = ?", id).toArray()[0];
    if (!row) throw new Refused("no_task", 404);
    return taskOf(row);
  }

  private write(author: Author, id: string, task: Fields, changes: Fields): { id: string; seq: number } {
    const seq = this.append(author, "task", id, changes);
    this.sql.exec("INSERT INTO tasks (id, seq, task) VALUES (?1, ?2, ?3) ON CONFLICT (id) DO UPDATE SET seq = ?2, task = ?3", id, seq, JSON.stringify(task));
    return { id, seq };
  }

  createTask(author: Author, body: Fields): Answer {
    const fields = checked(body, TASK_FIELDS);
    if (fields.title === undefined) throw new Refused("bad_title", 400);
    const now = time();
    const id = `t-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const task: Fields = { id, ...NEW_TASK, ...fields, created_at: now, created_by: author.agent ?? author.user, updated_at: now };
    if (task.status === "closed") task.closed_at = now;
    if (task.status === "in_progress") task.started_at = now;
    return { status: 201, body: this.write(author, id, task, task) };
  }

  /** Changes a task. With `if_seq`, only while that is still its newest change, so of two agents
   *  claiming one task at once the second is refused. */
  changeTask(author: Author, id: string, { if_seq, ...body }: Fields): Answer {
    const { seq, ...task } = this.read(id);
    if (if_seq !== undefined && if_seq !== seq) throw new Refused("changed", 409);
    const changes = { ...checked(body, TASK_FIELDS) };
    if (!Object.keys(changes).length) throw new Refused("no_change", 400);
    const now = time();
    changes.updated_at = now;
    if (changes.status !== undefined && (changes.status === "closed") !== (task.status === "closed")) {
      changes.closed_at = changes.status === "closed" ? now : null;
    }
    if (changes.status === "in_progress" && !task.started_at) changes.started_at = now;
    if (changes.status === "open") this.work.reopened(id);
    return { status: 200, body: this.write(author, id, { ...task, ...changes }, changes) };
  }

  /** Records a change to who is doing `task`, and shows it on the task. Work that goes back
   *  to the board leaves a task someone has since given to someone else, or moved on, as they put it. */
  private leased(by: string, kind: LeaseKind, task: string, data: Fields) {
    const agent = data.agent as string;
    const mine = kind === "lease.taken" || kind === "lease.takeover" || kind === "lease.done";
    const author: Author = { user: by, ...(mine && { agent }) };
    this.append(author, kind, task, data);
    const now = this.read(task);
    if (kind === "lease.done") {
      if (now.status !== "closed") this.changeTask(author, task, { status: "closed" });
    } else if (mine) {
      this.changeTask(author, task, { status: "in_progress", assignee: agent });
    } else if ((kind === "lease.ended" || kind === "stop.lifted") && now.status === "in_progress" && now.assignee === agent) {
      this.changeTask(author, task, { status: "open", assignee: null });
    }
  }

  /** Every task a Mac took and hasn't finished. One whose holder took it over says from whom, and when. */
  leases() {
    return this.work.list().map((lease) => {
      const took = this.sql.exec<{ kind: string; at: number; data: string }>("SELECT kind, at, data FROM events WHERE kind IN ('lease.taken', 'lease.takeover') AND ref = ? ORDER BY seq DESC LIMIT 1", lease.task).toArray()[0];
      return took?.kind === "lease.takeover" ? { ...lease, takeover: { at: took.at, from: JSON.parse(took.data).from as { user: string; node: string; agent: string } } } : lease;
    });
  }

  /** Stops the work on a task, for whoever put the task here or owns the agent on it. */
  stopTask(author: Author, id: string, body: Fields): Answer {
    checked(body, {});
    this.read(id);
    return { status: 200, body: this.work.stop(author.user, id) };
  }

  /** Lets stopped work be taken again. `canWrite` says who may still write in the project. */
  allowTask(author: Author, id: string, body: Fields, canWrite: (user: string) => boolean): Answer {
    checked(body, {});
    this.read(id);
    this.work.allow(author.user, id, this.host, canWrite);
    return { status: 200, body: { task: id } };
  }

  /** Keeps a part of an agent's output, which begins at `start` in it, for those who can read `channel`.
   *  Refused when the agent's owner can't read that channel themself. */
  keepOutput(of: OutputOf, channel: string | null, start: number, data: Uint8Array) {
    if (channel !== null) this.channel(of.user, channel);
    this.commit(() => this.output.keep(of, channel, start, data, Date.now()));
  }

  /** Whether `user` may read output of `owner`'s agent in `channel`, by the channels as they are now.
   *  When its Mac didn't say which channel, only its owner and the project's creator may. */
  private outputReader(user: string): (owner: string, channel: string | null) => boolean {
    const mine = new Set(this.channels(user).map((c) => c.id));
    return (owner, channel) => user === this.host || (channel === null ? user === owner : mine.has(channel));
  }

  /** The agents whose output `user` may read. */
  outputs(user: string) {
    const reads = this.outputReader(user);
    return this.output.list().filter((o) => reads(o.user, o.channel));
  }

  readOutput(user: string, of: OutputOf, since: number): Answer {
    const channel = this.output.channel(of);
    // The same answer for output that isn't kept and output in a channel they aren't in.
    if (channel === undefined || !this.outputReader(user)(of.user, channel)) throw new Refused("no_output", 404);
    const read = this.output.read(of, since);
    if (!read) throw new Refused("no_output", 404);
    return { status: 200, body: { ...of, ...read } };
  }

  /** Deletes what is kept of an agent's output, for whoever the agent is or the project's creator. */
  deleteOutput(author: Author, of: OutputOf, body: Fields): Answer {
    checked(body, {});
    if (author.user !== of.user && author.user !== this.host) throw new Refused("not_yours", 403);
    if (!this.output.delete(of)) throw new Refused("no_output", 404);
    return { status: 200, body: { ...of } };
  }

  /** What a node says of a task: that one of its agents takes it, has finished it, or how its Stop
   *  ended. Run once by its id, as a person's writes are. */
  nodeWork(by: Node, type: NodeWork, id: unknown, body: Fields): Answer {
    const fields = checked(body, NODE_FIELDS[type]);
    for (const k of Object.keys(NODE_FIELDS[type])) if (fields[k] === undefined) throw new Refused(`bad_${k}`, 400);
    const { task, agent, fence, outcome } = fields as { task: string; agent: string; fence: number; outcome: Outcome };
    const answer = this.once({ user: by.user }, id, () => {
      const { status } = this.read(task);
      if (type === "take") {
        this.work.mayTake(task);
        if (status !== "open") throw new Refused("not_open", 409);
        return { status: 200, body: this.work.take(by, task, agent, this.asker(task)) };
      }
      if (type === "finish") return { status: 200, body: { task, ...(this.work.finish(by, task, fence) && { stopped: true }) } };
      this.work.stopped(by, task, fence, outcome);
      return { status: 200, body: { task } };
    });
    // A take sent again after its answer was lost may since have been stopped, or taken over: the
    // first answer would have the node start work it no longer holds.
    if (type !== "take") return answer;
    if ((answer.body as Lease).task !== task) throw new Refused("id_used", 409);
    return { ...answer, body: this.commit(() => this.work.mayStart(by, task, (answer.body as Lease).fence)) };
  }

  /** Who put `task` here, by the sign-in that wrote it: a node's word for who asked isn't taken, or it
   *  could keep the work from being stopped. */
  private asker(task: string): string {
    return this.sql.exec<{ by: string }>("SELECT by FROM events WHERE kind = 'task' AND ref = ? ORDER BY seq LIMIT 1", task).one().by;
  }

  /** Renews what a node says it holds. `lost` are the tasks it no longer does. */
  renew(by: Node, held: readonly Pick<Lease, "task" | "fence">[]) {
    return this.commit(() => this.work.renew(by, held));
  }

  /** Whether a node has unfinished work or an unanswered Stop here. */
  holding(by: Node): boolean {
    return this.commit(() => this.work.holding(by));
  }

  /** The Stops a node hasn't answered. */
  stops(by: Node) {
    return this.work.stops(by);
  }

  /** The node's key was revoked: it will never answer again. */
  nodeRemoved(by: Node) {
    this.commit(() => this.work.removed(by));
  }

  comment(author: Author, task: string, body: Fields): Answer {
    this.read(task);
    const data = checked(body, { text: text(TEXT_MAX, 1) });
    if (data.text === undefined) throw new Refused("bad_text", 400);
    return { status: 201, body: { id: task, seq: this.append(author, "comment", task, data) } };
  }

  memories(): { key: string; seq: number; text: string }[] {
    return this.sql.exec<{ key: string; seq: number; text: string }>("SELECT key, seq, text FROM memories ORDER BY key").toArray();
  }

  /** Saves a memory, in place of the one its key had. A null text forgets it. */
  remember(author: Author, body: Fields): Answer {
    const { key, text } = checked(body, { ...MEMORY_FIELDS, text: orNull(MEMORY_FIELDS.text) }) as { key?: string; text?: string | null };
    if (key === undefined) throw new Refused("bad_key", 400);
    if (text === undefined) throw new Refused("bad_text", 400);
    if (text === null && !this.sql.exec("DELETE FROM memories WHERE key = ? RETURNING key", key).toArray().length) throw new Refused("no_memory", 404);
    const seq = this.append(author, "memory", key, { text });
    if (text !== null) this.sql.exec("INSERT INTO memories (key, seq, text) VALUES (?1, ?2, ?3) ON CONFLICT (key) DO UPDATE SET seq = ?2, text = ?3", key, seq, text);
    return { status: 200, body: { key, seq } };
  }

  /** Holds a batch of the tasks and memories a project kept in bd, out of sight until `finishImport`.
   *  `first` starts over, so an import that failed part way can be run again. Each import gets a random id
   *  at its first batch, which its finish must name: a finish from no import, or an older one, moves nothing. */
  stageImport({ tasks = [], memories = [], first }: Fields): Answer {
    if (!Array.isArray(tasks) || tasks.length > IMPORT_MAX || (first !== undefined && first !== true)) throw new Refused("bad_tasks", 400);
    if (!Array.isArray(memories) || memories.length > IMPORT_MAX) throw new Refused("bad_memories", 400);
    if (first) this.dropStaged();
    if (!this.importRun()) this.sql.exec("INSERT INTO import_run (id) VALUES (?)", crypto.randomUUID());
    for (const m of memories) {
      if (!m || typeof m !== "object" || !MEMORY_FIELDS.key(m.key)) throw new Refused("bad_memories", 400);
      if (Object.keys(m).length !== 2 || !MEMORY_FIELDS.text(m.text)) throw new Refused("bad_text", 400, m.key);
      if (this.sql.exec("SELECT 1 FROM import_memories WHERE key = ?", m.key).toArray().length) throw new Refused("memory_twice", 409, m.key);
      this.sql.exec("INSERT INTO import_memories (key, text) VALUES (?, ?)", m.key, m.text);
    }
    for (const t of tasks) {
      if (!t || typeof t !== "object" || !TASK_ID(t.id)) throw new Refused("bad_tasks", 400);
      const { id, comments = [], ...fields } = t as Fields & { id: string };
      try {
        if (checked(fields, { ...TASK_FIELDS, ...HISTORY_FIELDS }).title === undefined) throw new Refused("bad_title", 400);
        if (!list(Infinity, (c) => !!c && typeof c === "object" && Object.keys(c).length === 3 && !!checked(c as Fields, OLD_COMMENT))(comments)) throw new Refused("bad_comments", 400);
      } catch (e) {
        throw e instanceof Refused ? new Refused(e.code, e.status, id) : e;
      }
      if (this.sql.exec("SELECT 1 FROM import_tasks WHERE id = ?", id).toArray().length) throw new Refused("task_twice", 409, id);
      this.sql.exec("INSERT INTO import_tasks (id, task, comments) VALUES (?, ?, ?)", id, JSON.stringify({ id, ...fields, comments }), (comments as unknown[]).length);
    }
    return { status: 200, body: { ...this.staged(), import: this.importRun() } };
  }

  private importRun(): string | null {
    return this.sql.exec<{ id: string }>("SELECT id FROM import_run").toArray()[0]?.id ?? null;
  }

  private staged(): { tasks: number; comments: number; memories: number } {
    return this.sql.exec<{ tasks: number; comments: number; memories: number }>("SELECT count(*) AS tasks, coalesce(sum(comments), 0) AS comments, (SELECT count(*) FROM import_memories) AS memories FROM import_tasks").one();
  }

  private dropStaged() {
    this.sql.exec("DELETE FROM import_tasks; DELETE FROM import_memories; DELETE FROM import_run");
  }

  /** What an import holds, exactly as it would be kept, for whoever sent it to compare with bd. Pages
   *  hold about PAGE_CHARS each, the tasks first and then the memories: `next` names a task's row, or
   *  past MEMORY_PAGES a memory's, so it only grows. */
  readImport(after: number): { tasks: Fields[]; memories?: Fields[]; next: number | null } {
    const tasks: Fields[] = [];
    let chars = 0, next = after;
    if (after < MEMORY_PAGES) {
      for (const row of this.sql.exec<{ n: number; task: string }>("SELECT rowid AS n, task FROM import_tasks WHERE rowid > ? ORDER BY rowid", after)) {
        if (chars >= PAGE_CHARS) return { tasks, next };
        chars += row.task.length;
        next = row.n;
        tasks.push(JSON.parse(row.task));
      }
    }
    const memories: Fields[] = [];
    const from = Math.max(after - MEMORY_PAGES, 0);
    for (const { n, key, text } of this.sql.exec<{ n: number; key: string; text: string }>("SELECT rowid AS n, key, text FROM import_memories WHERE rowid > ? ORDER BY rowid", from)) {
      if (chars >= PAGE_CHARS) return { tasks, memories, next };
      chars += key.length + text.length;
      next = MEMORY_PAGES + n;
      memories.push({ key, text });
    }
    return { tasks, memories, next: null };
  }

  /** Makes a compared import the project's tasks and memories. It names the import its batches started,
   *  and the counts are what the sender compared: were a batch lost or added since, nothing moves. Its
   *  events aren't told one by one: clients page through them. `members` are those let in by then, whose
   *  names the log keeps from here on. */
  finishImport(author: Author, body: Fields, members: { id: string; role: string; name: string | undefined }[] = []): Answer {
    const run = this.importRun();
    if (!run || body.import !== run) throw new Refused("import_unknown", 409);
    const held = this.staged();
    if (body.tasks !== held.tasks || body.comments !== held.comments || body.memories !== held.memories) throw new Refused("import_differs", 409);
    for (let at = 0; ;) {
      const row = this.sql.exec<{ n: number; task: string }>("SELECT rowid AS n, task FROM import_tasks WHERE rowid > ? ORDER BY rowid LIMIT 1", at).toArray()[0];
      if (!row) break;
      at = row.n;
      const { comments, ...fields } = JSON.parse(row.task) as Fields & { id: string; comments: Fields[] };
      const now = time();
      const task = { ...NEW_TASK, created_at: now, created_by: null, updated_at: now, ...fields };
      this.write(author, fields.id, task, task);
      for (const c of comments) this.append(author, "comment", fields.id, { ...c, imported: true });
      this.fresh = [];
    }
    for (const { key, text } of this.sql.exec<{ key: string; text: string }>("SELECT key, text FROM import_memories ORDER BY key").toArray()) this.remember(author, { key, text });
    for (const m of members) this.place(m.id, m.role, m.name);
    this.fresh = [];
    this.dropStaged();
    return { status: 200, body: { ...held, seq: this.head() } };
  }
}

/** Now, to the second as bd keeps time, so a task reads the same in both. */
const time = () => `${new Date().toISOString().slice(0, 19)}Z`;

type Row = { seq: number; at: number; by: string; agent: string | null; kind: string; ref: string; data: string };

function eventOf({ agent, data, ...row }: Row): Event {
  return { ...row, ...(agent && { agent }), data: JSON.parse(data) };
}

function taskOf(row: { seq: number; task: string }): Fields & { seq: number } {
  return { ...JSON.parse(row.task), seq: row.seq };
}

/** The agent a write says it came from, taken out of its body with its id. */
export function authored(user: string, body: unknown): { author: Author; id: unknown; fields: Fields } {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Refused("bad_body", 400);
  const { id, agent, ...fields } = body as Fields;
  if (agent !== undefined && !NAME(agent)) throw new Refused("bad_agent", 400);
  return { author: { user, ...(agent !== undefined && { agent: agent as string }) }, id, fields };
}
