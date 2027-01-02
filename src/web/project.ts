// A project on the server, as the web app works in it. The server holds the one copy of its tasks,
// chat and channels, so nothing here is sealed or kept in the browser: opening it reads what is there,
// and its numbered events keep that current (relay/README.md, "Project server").
import { NEEDS_YOU, type Bead, type BeadDetail, type Comment } from '../boardLogic';
import { GENERAL, type Channel } from '../channelsLogic';
import type { ChatEvent } from '../thread';
import type { GuestView, Pending as Waiting } from '../app';
import type { RoomRole } from '../room';
import type { Holder, ServerPerson as Person, StopOutcome, TaskLease } from '../serverProjectLogic';
import { spelled } from '../spelledName';
import type { GuestEnv } from './guest';

/** `onServer: false`: still kept on its creator's Mac, so it can't open in the browser yet. */
export interface Listed { project: string; name: string | null; role: RoomRole; admitted: boolean; host: string; onServer?: false; membership?: string }
export type Invited = Omit<Listed, 'admitted' | 'onServer'> & { domain?: string };

/** The server's address as a person reads it ("yoke.is"), or nothing for a relay that isn't a full address. */
export function relayHost(relay: string): string | undefined {
  try { return new URL(relay).host || undefined; } catch { return undefined; }
}

/** `incomplete`: a project couldn't be asked about itself just now, so one may be missing. */
/** `uncounted`: their own verified addresses that can't use an invite sent to them. */
export interface MyProjects { projects: Listed[]; invites: Invited[]; incomplete?: boolean; uncounted?: string[] }

export type Json = Record<string, any>;
export interface LogEvent { seq: number; at: number; by: string; agent?: string; kind: string; ref: string; data: Json }
type Task = Bead & { seq: number };
/** `former`: who has left, by the names the server still has. An older server doesn't say. */
interface People { host: string; seq: number; members: Person[]; former?: { id: string; name: string }[] }
/** A task a Mac took, as the server lists it (relay/README.md, "Leases, takeover and Stop"). */
interface Lease { task: string; state: TaskLease['state']; user: string; agent: string; requester: string; outcome: StopOutcome | null; takeover?: { at: number; from: { user: string; agent: string } } }
interface Sending { id: string; text: string; at: number; channel: string; cook?: string; error?: string; posted?: boolean }

export const UNNAMED = 'Untitled project';
export const OPENS_LATER = "Opens fully here once it moves to Yoke's server";
export const JOINED_AGAIN = "You joined this project again, so Yoke didn't leave it.";
/** Where a project still kept on a Mac is: its creator's name, when the server knows it. */
export const onMacOf = (host: string) => host ? `${spelled(host)}'s Mac` : 'a Mac';
const REFUSED: Record<string, string> = {
  not_member: 'This project no longer lets your Yoke account in.', no_room: 'This project was deleted.',
  project_erased: 'This project was erased from the server when the person who made it deleted their account.',
  viewer: 'Viewers can read this project but not change it.', host_only: 'Only the person who made this project can do that.',
  owner_only: 'Only an Admin can do that.', no_channel: 'That channel is gone. Choose another one.',
  no_agent: "That agent's owner isn't in this channel.", agent_not_in_channel: "This channel doesn't hold that agent.",
  no_task: 'That task is gone.', tasks_not_here: "This project hasn't moved to the server yet.", changed: 'Someone else just changed this. Try again.',
  not_invited: 'This invite was withdrawn or has run out. Ask for a new one.', is_host: 'You made this project, so you are already in it.',
  bad_email: "That isn't an email address Yoke can invite.", too_many_invites: 'Too many invites are waiting. Withdraw one first.',
  rate_limited: 'Too many tries just now. Wait a minute and try again.', identity_unavailable: "Yoke couldn't check your account just now. Try again.",
  not_stopped: "This task isn't stopped any more.", joined_again: JOINED_AGAIN,
  bad_text: 'That is empty, or too long to send in one message.',
  room_quota: "You've reached 50 projects, the most one account can make. Delete one you no longer use to make another.",
  org_refused: "Yoke can't make projects for this account. Ask for help at yoke.is/support.", bad_name: 'Give the project a name.',
};
/** Why a request didn't go through. `refused`: the server said no, so sending it again won't help. `lost`: no answer
 *  that says either way, so a write may have been done. */
export class ApiError extends Error {
  readonly kind = 'project';
  constructor(readonly code: string, readonly refused: boolean, readonly lost = false, readonly membership?: string | null) {
    super(REFUSED[code] ?? (code === 'unreachable' ? "Yoke couldn't reach the server. Try again." : "Yoke couldn't do that just now. Try again."));
  }
}
const newId = (): string => crypto.randomUUID();

export class ProjectApi {
  constructor(protected env: Pick<GuestEnv, 'fetch' | 'token'>, readonly relay: string) {}
  /** Where project `id` is listened to, and what is said first there. */
  socketAt(id: string) { return `/api/projects/${id}/ws`; }
  async greeting(): Promise<Json> { return { type: 'auth', token: await this.env.token() }; }
  async call<T = Json>(method: string, path: string, body?: Json, beforeSend?: () => Promise<void>, prefix: '/api/projects' | '/api/rooms' = '/api/projects'): Promise<T> {
    let r: Response;
    const token = await this.env.token();
    if (beforeSend) await beforeSend();
    try {
      r = await this.env.fetch(`${this.relay}${prefix}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }) });
    } catch { throw new ApiError('unreachable', false, true); }
    const said = r.status === 204 ? {} : await r.json().catch(() => ({}));
    if (!r.ok) throw new ApiError(String(said?.error ?? ''), r.status >= 400 && r.status < 500 && r.status !== 401 && r.status !== 429, r.status >= 500,
      said?.error === 'joined_again' && (typeof said.membership === 'string' || said.membership === null) ? said.membership : undefined);
    return said as T;
  }
  mine() { return this.call<MyProjects>('GET', ''); }
  /** `POST path` on the relay itself, outside `/api/projects`. */
  private async post<T = Json>(path: string, body: Json): Promise<T> {
    let r: Response;
    const token = await this.env.token();
    try {
      r = await this.env.fetch(`${this.relay}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    } catch { throw new ApiError('unreachable', false); }
    const said = await r.json().catch(() => ({}));
    if (!r.ok) throw new ApiError(String(said?.error ?? ''), r.status >= 400 && r.status < 500 && r.status !== 401 && r.status !== 429);
    return said as T;
  }
  /** A new project on the server, made by this person, named `name`: a room in their own org whose
   *  tasks are the log's from the start (an import with nothing in it, as a moved project's ends).
   *  `guest_scope`: whoever they invite can join, not only people on their own team.
   *  `room` carries on one a failed try already made, so trying again doesn't make a second. */
  async create(name: string, room?: string, made?: (room: string) => void): Promise<string> {
    if (!room) {
      const { org } = await this.post<{ org: string }>('/api/orgs/own', {});
      room = (await this.post<{ room: string }>('/api/rooms', { org, kind: 'project', guest_scope: 'project' })).room;
      made?.(room);
    }
    try {
      const { import: run } = await this.call<{ import: string }>('POST', `/${room}/import`, { id: newId(), first: true });
      await this.call('POST', `/${room}/import/finish`, { id: newId(), import: run, tasks: 0, comments: 0, memories: 0 });
    } catch (e) {
      // A try that finished it before its answer was lost.
      if (!(e instanceof ApiError && e.code === 'tasks_on_server')) throw e;
    }
    await this.call('PATCH', `/${room}/name`, { id: newId(), name });
    return room;
  }
  /** `domain`: join through the domain the project is open to, rather than an invite to an address. */
  join(project: string, domain?: string) { return this.call<{ role: RoomRole; admitted: boolean; membership?: string }>('POST', `/${project}/join`, { id: newId(), ...(domain && { domain }) }); }
}

export class ServerProject {
  private ownMembership?: string;
  private membershipEpoch = 0;
  protected tasks = new Map<string, Task>();
  protected said = new Map<string, LogEvent>();
  protected channels: Channel[] = [];
  protected people = new Map<string, Person>(); private host = '';
  /** Names outlive membership: what someone wrote stays theirs after they go. */
  protected names = new Map<string, string>();
  private requests: Record<string, { state: string; reason?: string }> = {};
  private leases = new Map<string, Lease>();
  /** The newest event the leases read here take in. */
  private leasesAt = 0;
  /** Tasks a Mac finished while this tab watched, which that list leaves out. `late`: before a Stop reached it. */
  private finished = new Map<string, { user: string; agent: string; late: boolean }>();
  private sending: Sending[] = [];
  protected seq = 0;
  protected socket: WebSocket | null = null; protected connected = false; protected stopped = false;
  private removed = false; private deleted = false; private left_org = false; protected loaded = false;
  protected backoff = 1000; private resend?: ReturnType<typeof setTimeout>; private resendIn = 2000; protected timer?: ReturnType<typeof setTimeout>; protected heartbeat?: ReturnType<typeof setInterval>;
  private heard = 0; protected reading?: Promise<void>; private flushing = false;

  constructor(readonly api: ProjectApi, readonly me: { id: string; name: string }, public listed: Listed, readonly env: GuestEnv) { this.ownMembership = listed.membership; }
  get id() { return this.listed.project; }
  get sub() { return this.me.id; }
  call<T = Json>(method: string, path: string, body?: Json) { return this.api.call<T>(method, `/${this.id}${path}`, body); }
  write<T = Json>(method: string, path: string, body: Json, id = newId()) { return this.call<T>(method, path, { id, ...body }); }
  membership() { return this.ownMembership; }
  private takeMembers(read: Json, epoch = this.membershipEpoch) {
    if (epoch === this.membershipEpoch) this.ownMembership = typeof read.membership === 'string' ? read.membership : undefined;
    this.takePeople(read.members, read.former);
  }
  async refreshMembership(saved?: string) { if (this.listed.admitted) await this.readPeople(); else this.ownMembership = saved; }
  async leave(membership: string | undefined, beforeSend: () => Promise<void>) {
    try { await this.api.call('POST', `/${this.id}/leave`, { id: newId(), membership }, beforeSend, this.listed.admitted ? '/api/projects' : '/api/rooms'); }
    catch (e) {
      if (e instanceof ApiError && e.code === 'joined_again') {
        ++this.membershipEpoch;
        if (e.membership !== undefined) this.ownMembership = e.membership ?? '';
        else await this.readPeople().catch(() => {});
      }
      throw e;
    }
  }

  async open() {
    if (this.listed.admitted) await this.read();
    this.connect();
  }

  /** Everything as it is now. Events from the lowest number read here come after, and applying one twice changes nothing. */
  protected read(): Promise<void> {
    return (this.reading ??= (async () => {
      const epoch = this.membershipEpoch;
      const [c, t, m, r, leasesFrom] = await Promise.all([
        this.call('GET', '/channels'), this.call('GET', '/tasks'), this.call<People>('GET', '/members'), this.call('GET', '/requests'), this.readLeases(),
      ]);
      const from = Math.min(c.seq, t.seq, m.seq, r.seq, leasesFrom);
      this.tasks = new Map(t.tasks.map((task: Task) => [task.id, task]));
      for (const q of r.requests) this.requests[q.id] = { state: q.state, reason: q.reason };
      this.host = m.host;
      this.takeMembers(m, epoch);
      await this.takeChannels(c.channels);
      this.seq = from; this.loaded = true;
    })().finally(() => { this.reading = undefined; }));
  }
  /** Which tasks Macs have now. Answers the number of the newest event that takes in. */
  private async readLeases(): Promise<number> {
    const read = await this.call<{ leases: Lease[]; seq: number }>('GET', '/leases').catch((e: unknown) => {
      if (e instanceof ApiError && e.code === 'not_found') return null;
      throw e;
    });
    // A relay from before leases has none to list, and no events about them.
    if (!read) return Infinity;
    const { leases, seq } = read;
    // A slower answer from before one already taken in.
    if (this.stopped || this.removed || seq < this.leasesAt) return seq;
    this.leases = new Map(leases.map(l => [l.task, l])); this.leasesAt = seq;
    return seq;
  }
  /** Without `former`, as from a server that doesn't say who has left, the names heard while this was open stay. */
  private takePeople(members: Person[], former?: People['former']) {
    const named = members.map(p => ({ ...p, name: p.name || (p.id === this.sub && this.me.name) || 'Someone with no name' }));
    this.people = new Map(named.map(p => [p.id, p]));
    if (former) this.names = new Map(former.map(p => [p.id, p.name]));
    for (const p of named) this.names.set(p.id, p.name);
  }
  /** The channels this person can read now. What was said in one they can't any more goes at once. */
  protected async takeChannels(channels: { id: string; name: string; agents: string[] | null; people: string[] | null }[]) {
    const had = new Set(this.channels.map(c => c.id));
    this.channels = channels.map(c => ({ id: c.id, name: c.name, at: 0, ...(c.agents && { agents: c.agents }), ...(c.people && { people: c.people }) }));
    const now = new Set(channels.map(c => c.id));
    for (const [id, e] of this.said) if (!now.has(e.ref)) this.said.delete(id);
    await Promise.all(channels.filter(c => !had.has(c.id)).map(async c => {
      const messages = await this.latest(c.id);
      if (this.channels.some(x => x.id === c.id)) for (const e of messages) this.hear(e);
    }));
  }
  /** What was said last in a channel. */
  protected async latest(channel: string): Promise<LogEvent[]> {
    return (await this.call<{ messages: LogEvent[] }>('GET', `/channels/${channel}/messages`)).messages;
  }
  /** The number of the last event held, for the server to go on from. */
  protected since(): number | undefined { return this.seq; }
  protected hear(e: LogEvent) {
    this.said.set(e.data.id, e);
    this.sending = this.sending.filter(s => s.id !== e.data.id);
  }

  protected connect() {
    if (this.stopped) return;
    void (async () => {
      let greeting: Json;
      try { greeting = await this.api.greeting(); } catch (e) { return this.unsigned(e); }
      if (this.stopped) return;
      const ws = this.env.socket(this.api.relay.replace(/^http/, 'ws') + this.api.socketAt(this.id));
      this.socket = ws; this.heard = this.env.now();
      let events = Promise.resolve();
      ws.onopen = () => ws.send(JSON.stringify({ ...greeting, since: this.since() }));
      ws.onmessage = e => {
        if (ws === this.socket) this.heard = this.env.now();
        // One that can't be taken in ends the connection: the next one starts again from the last that was.
        events = events.then(() => ws === this.socket ? this.take(JSON.parse(String(e.data))) : undefined).catch(() => ws.close());
      };
      ws.onerror = () => ws.close();
      ws.onclose = e => { if (ws === this.socket) this.closed(e.code); };
      clearInterval(this.heartbeat);
      // A browser can't ping, so after a minute's silence the connection is made again. On a dead
      // network close() waits for an answer that can't come (Chrome waits a minute), so don't wait for it.
      this.heartbeat = setInterval(() => {
        if (this.env.now() - this.heard < 60_000) return this.beat(ws);
        if (ws === this.socket) this.closed(1006);
        ws.close();
      }, 20_000);
    })();
  }
  /** What to do when the sign-in to connect with couldn't be had. */
  protected unsigned(_error: unknown) { this.retry(); }
  /** Called every 20 s while something is still heard from the server. */
  protected beat(_ws: WebSocket) {}
  protected retry() {
    if (this.stopped) return;
    this.timer = setTimeout(() => this.connect(), this.backoff);
    this.backoff = Math.min(30_000, this.backoff * 2);
  }
  protected closed(code: number) {
    this.socket = null; this.connected = false; clearInterval(this.heartbeat);
    // 4001 is a sign-in the server didn't take in time as well as a place that is gone, so ask which.
    if (code === 4001) {
      void this.api.mine().then(({ projects, incomplete }) => incomplete || projects.some(p => p.project === this.id) ? this.retry() : this.out(code), () => this.retry());
    } else if ([4003, 4004, 4005].includes(code)) this.out(code);
    else this.retry();
    this.env.changed();
  }
  private out(code: number) {
    if (this.stopped) return;
    this.removed = true; this.deleted = code === 4005; this.left_org = code === 4004;
    this.forget();
    this.env.changed();
  }
  /** Out of the project: nothing of it stays in this tab. */
  protected forget() {
    this.tasks.clear(); this.said.clear(); this.people.clear(); this.channels = []; this.sending = []; this.requests = {}; this.leases.clear(); this.finished.clear();
  }

  protected async take(m: Json) {
    if (this.stopped) return;
    if (m.type === 'hello') {
      const was = this.listed.admitted;
      this.listed = { ...this.listed, role: m.role, admitted: m.admitted };
      this.connected = true; this.backoff = 1000;
      // Read again when they are let in, or let back in: their place decides what they may read.
      if (m.admitted && (!was || !this.loaded)) await this.read();
      if (!m.admitted) this.loaded = false;
      await this.flush();
    } else if (m.type === 'event') {
      await this.apply(m as unknown as LogEvent);
      this.seq = Math.max(this.seq, m.seq);
    } else if (m.type === 'more' || m.type === 'live') {
      this.seq = Math.max(this.seq, m.seq);
      if (m.type === 'more') this.socket?.send(JSON.stringify({ type: 'attach' }));
    } else return;
    this.env.changed();
  }
  protected async apply(e: LogEvent) {
    switch (e.kind) {
      case 'task': {
        const had = this.tasks.get(e.ref);
        if (!had || had.seq <= e.seq) this.tasks.set(e.ref, { ...had, ...e.data, id: e.ref, seq: e.seq } as Task);
        // Opened again, it is new work: how the last of it ended is no longer said of it.
        if (e.data.status && e.data.status !== 'closed') this.finished.delete(e.ref);
        return;
      }
      case 'message': if (this.channels.some(c => c.id === e.ref)) this.hear(e); return;
      case 'message_deleted':
        this.said.delete(e.data.id);
        this.sending = this.sending.filter(s => s.id !== e.data.id);
        return;
      case 'request': this.requests[e.data.id] = { state: e.data.state, reason: e.data.reason }; return;
      case 'channel': case 'channel_left': return this.takeChannels((await this.call('GET', '/channels')).channels);
      case 'member': {
        if (e.data.name) this.names.set(e.ref, e.data.name);
        const epoch = this.membershipEpoch;
        this.takeMembers(await this.call('GET', '/members'), epoch);
        // Someone who leaves takes their Macs with them, which can change a lease without an event of its own.
        if (e.seq > this.leasesAt) await this.readLeases();
        return;
      }
      case 'project': this.listed = { ...this.listed, name: e.data.name }; return;
      case 'lease.taken': case 'lease.takeover': case 'lease.ended': case 'lease.done': case 'stop': case 'stop.lifted':
        if (e.kind === 'lease.done') this.finished.set(e.ref, { user: e.by, agent: e.data.agent, late: false });
        else if (e.kind === 'stop') { const done = this.finished.get(e.ref); if (done && e.data.outcome === 'already_finished') done.late = true; }
        else this.finished.delete(e.ref);
        // The list says who may stop each, which an event doesn't. One read takes in every event up to its number.
        if (e.seq > this.leasesAt) await this.readLeases();
        return;
    }
  }

  /** Sends a message. Its id is made here, so one sent again after a lost answer is posted once. */
  async send(text: string, context?: unknown, cook?: string, channel = GENERAL) {
    if (!text.trim()) throw new Error('Say something first.');
    if (this.removed) throw new ApiError('not_member', true);
    if (this.listed.role === 'viewer') throw new ApiError('viewer', true);
    this.sending.push({ id: newId(), text: typeof context === 'string' && context ? `${context}\n\n${text}` : text, at: this.env.now(), channel, ...(cook && { cook }) });
    this.env.changed();
    await this.flush();
  }
  private async flush() {
    if (this.flushing || !this.listed.admitted) return;
    this.flushing = true;
    try {
      for (let s; (s = this.sending.find(x => !x.error && !x.posted)); ) {
        const owners = s.cook ? this.agents().filter(a => a.name === s.cook) : [];
        if (s.cook && owners.length !== 1) {
          s.error = owners.length ? `Two people here have an agent called ${s.cook}, so Yoke can't tell which you mean.` : REFUSED.no_agent;
          continue;
        }
        try {
          await this.write('POST', '/messages', { text: s.text, channel: s.channel, ...(s.cook && { to: { member: owners[0].owner, agent: s.cook } }) }, s.id);
          // Its event takes its place in the thread; until that comes it stays here as sent.
          s.posted = true; this.resendIn = 2000;
        } catch (e) {
          if (!(e instanceof ApiError) || !e.refused) {
            // It keeps its place and its id, and goes again by itself.
            clearTimeout(this.resend);
            if (!this.stopped && !this.removed) this.resend = setTimeout(() => void this.flush(), this.resendIn);
            this.resendIn = Math.min(30_000, this.resendIn * 2);
            return;
          }
          s.error = e.message;
        }
      }
    } finally { this.flushing = false; this.env.changed(); }
  }
  dismiss(id: string) { this.sending = this.sending.filter(s => s.id !== id || !s.error); this.env.changed(); }

  /** The agents known here and whose each is: those that have written in the chat. The server keeps no list of them. */
  protected agents(): { name: string; owner: string }[] {
    return [...new Map([...this.said.values()].flatMap(e => e.agent && this.people.has(e.by) ? [[`${e.by}/${e.agent}`, { name: e.agent, owner: e.by }] as const] : [])).values()];
  }
  protected name(id: string) { return this.people.get(id)?.name || this.names.get(id) || (id === this.sub ? this.me.name || 'you' : 'Someone who left'); }

  thread(): ChatEvent[] {
    return [...this.said.values()].sort((a, b) => a.seq - b.seq).map(e => {
      const { id, text, to, re } = e.data;
      // An agent's answer to what it was asked goes under that message. Anything else it says is its own.
      const asked = re && this.said.get(re)?.data.to;
      if (e.agent && asked?.agent === e.agent && asked.member === e.by) return { type: 'reply', id: String(re), at: e.at, file: '', seq: e.seq, is_final: true, text };
      const author = e.agent ? { id: `${e.by}/${e.agent}`, name: e.agent, role: 'guest' as const } : { id: e.by, name: this.name(e.by), role: 'guest' as const };
      return { type: 'sent', id, at: e.at, text, to: this.id, label: to?.agent ?? '', author, ...(to && { cook: to.agent }) };
    });
  }
  /** The project's tasks and epics. An idea people are thinking over isn't work yet, so it isn't one. */
  beads(): Bead[] { return [...this.tasks.values()].filter((task) => !task.labels?.includes('yoke:idea')).map(({ seq: _seq, ...task }) => task); }
  async bead(id: string): Promise<BeadDetail> {
    const { task, comments } = await this.call<{ task: Task; comments: LogEvent[] }>('GET', `/tasks/${encodeURIComponent(id)}`);
    const { seq: _seq, ...bead } = task;
    return { bead, comments: comments.map((c): Comment => ({ author: c.data.author ?? c.agent ?? this.name(c.by), text: c.data.text, created_at: c.data.created_at ?? new Date(c.at).toISOString() })) };
  }
  /** What the agents are doing isn't on the server, so their state is said to be unknown. */
  status() {
    return { kitchen_id: this.id, agents: this.agents().map(({ name, owner }) => ({ name, role: 'cook', state: 'unknown', active: null, owner: { id: owner, name: this.name(owner) } })) };
  }
  async create(title: string, kind: 'task' | 'epic'): Promise<string> {
    const maybe = { kind: 'unconfirmed', message: "the server didn't say whether it was added" };
    const { id, seq } = await this.write<{ id?: string; seq: number }>('POST', '/tasks', { title, issue_type: kind })
      .catch((e) => { throw e instanceof ApiError && e.lost ? maybe : e; });
    if (!id) throw maybe;
    // Its own event, with every field, may have come first.
    if (!this.tasks.has(id)) await this.apply({ kind: 'task', ref: id, seq, data: { title, status: 'open', issue_type: kind, priority: 2, labels: [] } } as unknown as LogEvent);
    return id;
  }
  /** Changes fields, and shows them at once rather than when their event comes back. */
  private async patch(id: string, fields: Json) {
    const { seq } = await this.write<{ seq: number }>('PATCH', `/tasks/${encodeURIComponent(id)}`, fields);
    const { if_seq: _, ...data } = fields;
    const had = this.tasks.get(id);
    // It keeps the seq it had: someone else's change from just before this one may still be on its way.
    if (had && had.seq < seq) this.tasks.set(id, { ...had, ...data } as Task);
  }
  /** Changes fields worked out from the task's labels, only while those are still its labels: if someone changed
   *  the task first, it is read again. `next` answers null when there is nothing to change. */
  private async relabel(id: string, next: (labels: string[]) => Json | null) {
    let task = this.tasks.get(id);
    for (let tries = 3; ; tries--) {
      const fields = next(task?.labels ?? []);
      if (!fields) return;
      try { return await this.patch(id, { ...fields, if_seq: task?.seq }); }
      catch (e) { if (tries === 1 || !(e instanceof ApiError && e.code === 'changed')) throw e; }
      task = (await this.call<{ task: Task }>('GET', `/tasks/${encodeURIComponent(id)}`)).task;
    }
  }
  /** A Board change, as the Mac app's `bead_write` names them. Answers the name it is recorded under. */
  async change(id: string, w: { kind: string; [field: string]: unknown }): Promise<string> {
    const task = `/tasks/${encodeURIComponent(id)}`;
    if (w.kind === 'comment') await this.write('POST', `${task}/comments`, { text: w.text });
    else if (w.kind === 'label') await this.relabel(id, labels => labels.includes(String(w.label)) ? null : { labels: [...labels, w.label] });
    // Any status but blocked settles what the task asked of a person, as the Mac app's write does.
    else if (w.kind === 'status' && w.status !== 'blocked') await this.relabel(id, labels => ({ status: w.status, ...(labels.includes(NEEDS_YOU) && { labels: labels.filter(l => l !== NEEDS_YOU) }) }));
    else if (['title', 'status', 'rank', 'priority'].includes(w.kind)) await this.patch(id, { [w.kind]: w[w.kind] ?? null });
    else if (w.kind === 'assignee') await this.patch(id, { assignee: w.assignee || null });
    else throw new ApiError('not_found', true);
    return this.name(this.sub);
  }
  /** Stops the work on a task, or with `allow` lets a stopped one be taken again. Answers how a Stop
   *  ended, null while its Mac hasn't said. */
  async lease(id: string, act: 'stop' | 'allow'): Promise<StopOutcome | null> {
    try {
      const { outcome = null } = await this.write<{ outcome?: StopOutcome | null }>('POST', `/tasks/${encodeURIComponent(id)}/${act}`, {});
      return outcome;
    } catch (e) {
      if (e instanceof ApiError && e.code === 'not_yours') throw { kind: 'project', message: 'Only the person who added this task, or whose agent has it, can do that.' };
      throw e;
    } finally {
      // Its event may be slow to come, or already here. A failed read leaves it to that event.
      await this.readLeases().catch(() => {});
      this.env.changed();
    }
  }
  /** Each task a Mac took, with who that is and what this person may do about it, by the server's rules (`Leases` in relay/src/leases.ts). */
  private taken(): Record<string, TaskLease> {
    const writes = (id: string) => { const p = this.people.get(id); return !!p?.admitted && p.role !== 'viewer'; };
    const holder = (l: { user: string; agent: string }): Holder => ({ agent: l.agent, owner: this.name(l.user), mine: l.user === this.sub });
    const me = this.listed.admitted && this.listed.role !== 'viewer';
    const late = [...this.finished].filter(([id, f]) => f.late && !this.leases.has(id)).map(([id, f]): [string, TaskLease] =>
      [id, { ...holder(f), state: 'done', outcome: 'already_finished', stop: false, allow: false, allowers: [] }]);
    return Object.fromEntries([...late, ...[...this.leases.values()].map((l): [string, TaskLease] => {
      const theirs = [...new Set([l.requester, l.user])], able = theirs.filter(writes);
      const allowers = able.length ? able : [this.host];
      return [l.task, {
        ...holder(l), state: l.state, outcome: l.outcome, ...(l.takeover && { takeover: { at: l.takeover.at, from: { ...holder(l.takeover.from), ...(l.takeover.from.user === l.user && { otherMac: true }) } } }),
        stop: me && theirs.includes(this.sub) && (l.state === 'leased' || (l.state === 'board' && !l.outcome)),
        allow: me && l.state === 'stopped' && allowers.includes(this.sub),
        allowers: allowers.map(id => this.name(id)),
      }];
    })]);
  }
  async invites() { return (await this.call('GET', '/invites')).invites; }
  async remove(member: string) { await this.call('DELETE', `/members/${member}`); await this.readPeople(); }
  async admit(member: string) { await this.write('POST', `/members/${member}/admit`, {}); await this.readPeople(); }
  protected async readPeople() { const epoch = this.membershipEpoch; this.takeMembers(await this.call('GET', '/members'), epoch); this.env.changed(); }
  members(): Person[] { return [...this.people.values()]; }

  view(): GuestView {
    const { role, admitted } = this.listed;
    const waiting: Waiting[] = this.sending.map(s => ({ id: s.id, text: s.text, at: s.at, ...(s.channel !== GENERAL && { channel: s.channel }), ack: s.error ? { status: 'refused', error: s.error } : s.posted ? { status: 'sent' } : null }));
    const placed = Object.fromEntries([...[...this.said.values()].map(e => [e.data.id, e.ref]), ...this.sending.map(s => [s.id, s.channel])].filter(([, c]) => c !== GENERAL));
    return {
      room: this.id, member: this.sub, name: this.name(this.sub), connected: this.connected, admitted, access: role,
      // No Mac has to be online for this project.
      host_online: this.connected, server: { requests: this.requests, mine: this.host === this.sub, people: this.members(), at: relayHost(this.api.relay), leases: this.taken() },
      removed: this.removed, revoked: this.removed && !this.left_org, deleted: this.deleted, left_org: this.left_org, problem: null, omitted_beads: 0,
      outbox: waiting, host: null,
      channels: this.channels.length ? { channels: this.channels, placed, names: Object.fromEntries(this.names) } : null,
    };
  }
  stop() {
    this.stopped = true; this.connected = false;
    clearTimeout(this.timer); clearTimeout(this.resend); clearInterval(this.heartbeat);
    const ws = this.socket; this.socket = null; ws?.close();
    this.forget();
  }
}
