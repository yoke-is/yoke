// A project's log on the server: the one copy of its tasks and chat, written only here. Every change is a
// numbered event, stored in the same transaction as what it changed, so a client that says the last
// number it saw is sent exactly what it missed.

/** A refusal a client is told: its code and HTTP status. */
export class Refused extends Error {
  constructor(readonly code: string, readonly status: number) {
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
  /** What the event is about: a task's id, or the channel's for what happens in one. */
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

export interface LogEnv {
  /** Days a request's id is remembered, so sending it again doesn't run it twice. */
  PROJECT_ID_DAYS?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const ID_DAYS = 14;
/** A page ends at whichever comes first. */
export const PAGE_EVENTS = 500;
export const PAGE_CHARS = 1024 * 1024;
export const IMPORT_MAX = 200;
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

type Fields = Record<string, unknown>;
const text = (max: number, min = 0) => (v: unknown) => typeof v === "string" && v.length <= max && v.trim().length >= min;
const matches = (re: RegExp) => (v: unknown) => typeof v === "string" && re.test(v);
const orNull = (ok: (v: unknown) => boolean) => (v: unknown) => v === null || ok(v);
const list = (max: number, ok: (v: unknown) => boolean) => (v: unknown) => Array.isArray(v) && v.length <= max && v.every(ok);

const REQUEST_ID = matches(/^[A-Za-z0-9_-]{16,64}$/);
const TASK_ID = matches(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const WORD = matches(/^[a-z][a-z_-]{0,31}$/);
const TIME = (v: unknown) => typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v));
const NAME = text(100, 1);

/** What a person or agent may set on a task. The names are the task tracker's, so boards read both alike. */
const TASK_FIELDS: Record<string, (v: unknown) => boolean> = {
  title: text(500, 1),
  description: text(TEXT_MAX),
  status: WORD,
  issue_type: WORD,
  priority: (v) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 4,
  assignee: orNull(NAME),
  labels: list(50, NAME),
  parent: orNull(TASK_ID),
  dependencies: list(200, (d) => !!d && typeof d === "object" && Object.keys(d).length === 2 && TASK_ID((d as Fields).depends_on_id) && WORD((d as Fields).type)),
  close_reason: orNull(text(TEXT_MAX)),
  defer_until: orNull(TIME),
  rank: orNull((v) => Number.isInteger(v) && (v as number) >= 1),
};
/** What only an import may set: the server writes these itself otherwise. */
const HISTORY_FIELDS: typeof TASK_FIELDS = {
  created_at: TIME,
  created_by: orNull(NAME),
  updated_at: TIME,
  closed_at: orNull(TIME),
};
const CHANNEL_FIELDS: typeof TASK_FIELDS = {
  name: text(40, 1),
  agents: orNull(list(50, NAME)),
  people: orNull(list(200, matches(/^user_\w+$/))),
};
/** Events that belong to a channel, named in `ref`: only its readers see them. */
const IN_CHANNEL = new Set(["channel", "message"]);
const NEW_TASK = { description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], closed_at: null };

/** `body` with only known, well-formed fields, or a refusal naming the first that isn't. */
function checked(body: Fields, allowed: typeof TASK_FIELDS): Fields {
  for (const [k, v] of Object.entries(body)) {
    if (!Object.hasOwn(allowed, k) || !allowed[k](v)) throw new Refused(`bad_${Object.hasOwn(allowed, k) ? k : "field"}`, 400);
  }
  return body;
}

export class ProjectLog {
  private sql: SqlStorage;
  /** Events of the write under way, told to clients once it is stored. */
  private fresh: Event[] = [];

  /** `host` is the project's creator, who reads every channel. */
  constructor(private storage: DurableObjectStorage, private env: LogEnv, private host: string, private publish: (event: Event) => void) {
    this.sql = storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, by TEXT NOT NULL, agent TEXT, kind TEXT NOT NULL, ref TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_by_ref ON events (kind, ref, seq);
      CREATE TABLE IF NOT EXISTS request_ids (id TEXT PRIMARY KEY, by TEXT NOT NULL, at INTEGER NOT NULL, answer TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS request_ids_by_time ON request_ids (at);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, task TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, name TEXT NOT NULL, agents TEXT, people TEXT);
    `);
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
    this.sql.exec("DELETE FROM request_ids WHERE at <= ?", now - days(this.env.PROJECT_ID_DAYS, ID_DAYS));
    const prior = this.sql.exec<{ by: string; answer: string }>("SELECT by, answer FROM request_ids WHERE id = ?", id as string).toArray()[0];
    if (prior) {
      if (prior.by !== author.user) throw new Refused("id_used", 409);
      return JSON.parse(prior.answer);
    }
    this.fresh = [];
    const answer = this.storage.transactionSync(() => {
      const a = run();
      this.sql.exec("INSERT INTO request_ids (id, by, at, answer) VALUES (?, ?, ?, ?)", id as string, author.user, now, JSON.stringify(a));
      return a;
    });
    for (const event of this.fresh) this.publish(event);
    return answer;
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

  /** Posts a message, whose id is its request's. */
  post(author: Author, id: string, body: Fields): Answer {
    const { channel = GENERAL, ...data } = body;
    const { id: ref } = this.channel(author.user, channel);
    checked(data, { text: text(TEXT_MAX, 1), re: REQUEST_ID });
    if (data.text === undefined) throw new Refused("bad_text", 400);
    return { status: 201, body: { id, seq: this.append(author, "message", ref, { id, ...data }) } };
  }

  /** Adds a channel, or changes one its author can read. `members` is everyone in the project, those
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
    return { status: was ? 200 : 201, body: { id: ref, seq } };
  }

  /** Takes someone who is out of the project out of its channels, so coming back doesn't put them in again. */
  leaveChannels(member: string) {
    for (const c of this.channels(this.host)) {
      if (c.people?.includes(member)) this.sql.exec("UPDATE channels SET people = ? WHERE id = ?", JSON.stringify(c.people.filter((p) => p !== member)), c.id);
    }
  }

  tasks(): Fields[] {
    return this.sql.exec<{ seq: number; task: string }>("SELECT seq, task FROM tasks ORDER BY rowid").toArray().map(taskOf);
  }

  /** A task with its comments, which live only in the log. */
  task(id: string): { task: Fields; comments: Event[] } {
    const comments = this.sql.exec<Row>("SELECT * FROM events WHERE kind = 'comment' AND ref = ? ORDER BY seq", id).toArray().map(eventOf);
    return { task: this.read(id), comments };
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
    const now = new Date().toISOString();
    const id = `t-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const task: Fields = { id, ...NEW_TASK, ...fields, created_at: now, created_by: author.agent ?? author.user, updated_at: now };
    if (task.status === "closed") task.closed_at = now;
    return { status: 201, body: this.write(author, id, task, task) };
  }

  /** Changes a task. With `if_seq`, only while that is still its newest change, so of two agents
   *  claiming one task at once the second is refused. */
  changeTask(author: Author, id: string, { if_seq, ...body }: Fields): Answer {
    const { seq, ...task } = this.read(id);
    if (if_seq !== undefined && if_seq !== seq) throw new Refused("changed", 409);
    const changes = { ...checked(body, TASK_FIELDS) };
    if (!Object.keys(changes).length) throw new Refused("no_change", 400);
    const now = new Date().toISOString();
    changes.updated_at = now;
    if (changes.status !== undefined && (changes.status === "closed") !== (task.status === "closed")) {
      changes.closed_at = changes.status === "closed" ? now : null;
    }
    return { status: 200, body: this.write(author, id, { ...task, ...changes }, changes) };
  }

  comment(author: Author, task: string, body: Fields): Answer {
    this.read(task);
    const data = checked(body, { text: text(TEXT_MAX, 1) });
    if (data.text === undefined) throw new Refused("bad_text", 400);
    return { status: 201, body: { id: task, seq: this.append(author, "comment", task, data) } };
  }

  /** Takes tasks, with their comments, from where the project kept them before. One already here is
   *  left as it is and named in `skipped`. */
  importTasks(author: Author, tasks: unknown): Answer {
    if (!Array.isArray(tasks) || tasks.length > IMPORT_MAX) throw new Refused("bad_tasks", 400);
    const skipped: string[] = [];
    for (const t of tasks) {
      if (!t || typeof t !== "object" || !TASK_ID(t.id)) throw new Refused("bad_tasks", 400);
      const { id, comments = [], ...rest } = t as Fields & { id: string };
      const fields = checked(rest, { ...TASK_FIELDS, ...HISTORY_FIELDS });
      if (fields.title === undefined || !Array.isArray(comments)) throw new Refused("bad_tasks", 400);
      if (this.sql.exec("SELECT 1 FROM tasks WHERE id = ?", id).toArray().length) {
        skipped.push(id);
        continue;
      }
      const now = new Date().toISOString();
      const task = { id, ...NEW_TASK, created_at: now, created_by: null, updated_at: now, ...fields };
      this.write(author, id, task, task);
      for (const c of comments) {
        if (!c || typeof c !== "object") throw new Refused("bad_comments", 400);
        const comment = checked(c, { author: text(100), text: text(TEXT_MAX), created_at: TIME });
        this.append(author, "comment", id, { ...comment, imported: true });
      }
    }
    return { status: 200, body: { imported: tasks.length - skipped.length, skipped } };
  }
}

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
