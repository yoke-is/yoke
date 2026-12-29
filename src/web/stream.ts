// A live stream, as someone with its link watches it in the web app: the project read through the
// stream's own routes and socket (relay/README.md, "Live streams"), already redacted by the server.
// Nothing here can change the project, and nothing of it is kept in the browser.
import type { BeadDetail } from '../boardLogic';
import type { GuestView } from '../app';
import type { GuestEnv } from './guest';
import { ApiError, ProjectApi, ServerProject, type Json, type LogEvent } from './project';

export interface LiveLink { room: string; stream: string; token: string | null; relay: string | null }

/** The stream an address names, or null for any other address. The token is only ever in the fragment. */
export function liveLink(url: Pick<Location, 'pathname' | 'hash'>): LiveLink | null {
  const at = /^\/live\/([0-9a-f]{32})\/([0-9a-f]{32})\/?$/.exec(url.pathname);
  if (!at) return null;
  const f = new URLSearchParams(url.hash.slice(1)), token = f.get('t');
  return { room: at[1], stream: at[2], token: token && /^[0-9a-f]{64}$/.test(token) ? token : null, relay: f.get('relay') };
}

/** `liveLink`, with the fragment taken out of the address and the tab's history. */
export function takeLiveLink(location: Pick<Location, 'pathname' | 'hash'>, history: Pick<History, 'replaceState'>): LiveLink | null {
  const link = liveLink(location);
  if (link) history.replaceState(null, '', `/live/${link.room}/${link.stream}`);
  return link;
}

const AFTER_SIGN_IN = 'yoke.web.live';
type Tab = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
/** Keeps the link in this tab while its person signs in, and takes it back out. */
export const keepLiveLink = (tab: Tab, link: LiveLink) => tab.setItem(AFTER_SIGN_IN, JSON.stringify(link));
export function takeKeptLiveLink(tab: Tab): LiveLink | null {
  const kept = tab.getItem(AFTER_SIGN_IN);
  tab.removeItem(AFTER_SIGN_IN);
  if (!kept) return null;
  try {
    const { room, stream, token, relay } = JSON.parse(kept);
    return liveLink({ pathname: `/live/${room}/${stream}`, hash: `#${new URLSearchParams({ t: String(token), ...(relay && { relay: String(relay) }) })}` });
  } catch { return null; }
}

/** What stands for a name the server hides without sending a placeholder for it. */
const HIDDEN_NAME = '\uE000n8\uE001';
/** Messages of each channel read before anyone scrolls: two of the server's pages. */
const FIRST_PAGES = 2;
const PAUSED_RETRY = 60_000;
const REFIT_WAIT = 5_000;

/** The stream's routes in place of the project's. A write is refused here, before it is sent. */
export class StreamApi extends ProjectApi {
  /** Whether the server asked for a sign-in: until it does, it isn't told who is watching. */
  signedIn = false;
  constructor(env: Pick<GuestEnv, 'fetch' | 'token'>, relay: string, private link: { room: string; stream: string; token: string }) { super(env, relay); }
  override socketAt() { return `/api/projects/${this.link.room}/streams/${this.link.stream}/ws`; }
  override async greeting(): Promise<Json> {
    return { type: 'watch', token: this.link.token, ...(this.signedIn && { auth: await this.env.token() }) };
  }
  refreshSignIn() { return this.env.token(true); }
  override async call<T = Json>(method: string, path: string): Promise<T> {
    if (method !== 'GET') throw new ApiError('viewer', true);
    const part = path.slice(`/${this.link.room}/`.length);
    // A stream shows neither, and has no route for them.
    if (part === 'requests') return { requests: [], seq: Infinity } as T;
    if (part === 'leases') return { leases: [], seq: Infinity } as T;
    const auth = this.signedIn ? await this.env.token() : null;
    let r: Response;
    try {
      r = await this.env.fetch(`${this.relay}/api/projects/${this.link.room}/streams/${this.link.stream}/${part}`, {
        method, headers: { 'x-yoke-stream-token': this.link.token, ...(auth && { authorization: `Bearer ${auth}` }) },
      });
    } catch { throw new ApiError('unreachable', false, true); }
    const said = await r.json().catch(() => ({}));
    if (!r.ok) throw new ApiError(String(said?.error ?? ''), r.status === 404 || r.status === 403, r.status >= 500);
    // Someone hidden has no id, and still needs a place of their own here.
    if (part === 'members') said.members = said.members.map((m: Json, i: number) => ({ id: `hidden-${i}`, admitted: true, ...m }));
    // One held back whole says nothing the board could place it by, so it is counted instead.
    if (part === 'tasks') {
      const all: Json[] = said.tasks;
      said.tasks = all.filter((t) => !t.withheld);
      said.omitted = (said.omitted ?? 0) + all.length - said.tasks.length;
    }
    if (said.task?.withheld) throw new ApiError('not_found', true);
    return said as T;
  }
}

/** Where the stream stands for whoever watches it. */
export type StreamState = 'opening' | 'live' | 'reconnecting' | 'paused' | 'full' | 'ended' | 'sign-in' | 'members-only' | 'removed';
/** The states nothing follows: the project leaves the page. */
export const OVER: readonly StreamState[] = ['ended', 'sign-in', 'members-only', 'removed'];

export class StreamProject extends ServerProject {
  state: StreamState = 'opening';
  /** Goes up with each change to the tasks held. */
  taskChanges = 0;
  private level = '';
  /** Counts what was forgotten: an answer asked for before that is of another level, or of before a pause. */
  private era = 0;
  /** How many tasks the board last read left out: to fit, or because the server couldn't hide what they hold. */
  private omitted = 0;
  private refit?: ReturnType<typeof setTimeout>;
  /** The tasks held may lack a change until they are read again. */
  private owed = false;
  /** The oldest message read in each channel; null once there are none older. */
  private oldest = new Map<string, number | null>();
  private pagingBack = new Set<string>();
  /** A sign-in the server refused was made afresh once already. */
  private renewed = false;

  constructor(readonly stream: StreamApi, room: string, env: GuestEnv, private hasSignIn: () => boolean) {
    super(stream, { id: '', name: '' }, { project: room, name: null, role: 'viewer', admitted: true, host: '' }, env);
  }
  /** Whether there is a project to show. */
  get shown() { return this.loaded; }

  override async open() { this.set('opening'); this.connect(); }
  /** Tries a full stream once more. */
  again() {
    if (this.state !== 'full') return;
    clearTimeout(this.timer);
    this.set('opening');
    this.connect();
    this.env.changed();
  }
  private set(state: StreamState) { this.state = state; }
  override async call<T = Json>(method: string, path: string, body?: Json): Promise<T> {
    const era = this.era, answer = await super.call<T>(method, path, body);
    if (path === '/tasks' && era === this.era) this.omitted = (answer as Json).omitted;
    return answer;
  }

  // Without a number the server starts from now, and everything before that is read once it says hello.
  protected override since() { return this.loaded ? this.seq : undefined; }

  /** Reads everything again, from nothing: what is held may be from before a pause or another level. */
  private async fresh() {
    this.forget();
    this.loaded = false;
    // One still under way, from the connection before, began with what is forgotten now.
    await this.reading?.catch(() => {});
    this.forget();
    this.loaded = this.owed = false;
    await this.read();
    this.taskChanges++;
  }
  protected override forget() { super.forget(); this.oldest.clear(); this.omitted = 0; this.era++; }

  protected override async latest(channel: string): Promise<LogEvent[]> {
    const all: LogEvent[] = [], era = this.era;
    this.oldest.delete(channel);
    for (let i = 0; i < FIRST_PAGES && this.oldest.get(channel) !== null; i++) all.push(...await this.page(channel));
    return era === this.era ? all : [];
  }
  private async page(channel: string): Promise<LogEvent[]> {
    const before = this.oldest.get(channel), era = this.era;
    const { messages, more } = await this.call<{ messages: LogEvent[]; more: boolean }>('GET', `/channels/${channel}/messages${before ? `?before=${before}` : ''}`);
    if (era === this.era) this.oldest.set(channel, more && messages.length ? messages[0].seq : null);
    return messages;
  }
  /** Reads a page of what was said before what is here, as someone scrolls up to it. */
  async older(channel: string): Promise<void> {
    if (!this.loaded || !this.oldest.get(channel) || this.pagingBack.has(channel)) return;
    this.pagingBack.add(channel);
    try {
      const era = this.era;
      const messages = await this.page(channel);
      if (era !== this.era || !this.channels.some((c) => c.id === channel)) return;
      for (const e of messages) this.hear(e);
      this.env.changed();
    } catch {
      // Asked for again at the next scroll. The socket says whether the stream is paused: this answer can come after its Resume.
    } finally { this.pagingBack.delete(channel); }
  }

  protected override hear(e: LogEvent & { withheld?: true }) {
    // One held back whole says nothing, not even whose it is.
    if (e.withheld || !e.data.id) return;
    // Two people hidden may be one or two, so nobody is taken for the writer of the line before.
    super.hear(e.by ? e : { ...e, by: `hidden-by-${e.seq}` });
  }

  protected override async take(m: Json) {
    if (this.stopped) return;
    try {
      switch (m.type) {
        case 'hello':
          this.connected = true; this.backoff = 1000; this.renewed = false;
          this.listed = { ...this.listed, name: m.name };
          this.set('live');
          this.seenBy(m.visibility);
          await this.at(m.level);
          break;
        case 'state':
          this.set(m.state === 'paused' ? 'paused' : 'live');
          this.seenBy(m.visibility);
          await this.at(m.level);
          break;
        case 'channels': await this.takeChannels((await this.call('GET', '/channels')).channels); break;
        case 'truncated': await this.fresh(); break;
        case 'event':
          // A page can come after what it holds was read, or sent already.
          if (m.seq <= this.seq) return;
          await this.apply(m as LogEvent);
          this.seq = m.seq;
          break;
        default: return super.take(m);
      }
    } catch (e) {
      // Paused before it could be read: the Resume reads it.
      if (!(e instanceof ApiError && e.code === 'paused')) throw e;
      this.loaded = false; this.set('paused');
    }
    this.env.changed();
  }
  /** Who is watching is told only while the stream is for members. */
  private seenBy(visibility: string) { if (visibility === 'anyone') this.stream.signedIn = false; }
  /** Everything held was redacted at one level. At another its ids and words are others, so it is read again. */
  private async at(level: string) {
    if (this.level && level !== this.level) { this.forget(); this.loaded = false; this.env.changed(); }
    this.level = level;
    if (this.state !== 'live') return;
    if (!this.loaded) await this.fresh();
    else if (this.owed) this.fitAgain();
  }

  protected override async apply(e: LogEvent & { withheld?: true }) {
    if (e.kind === 'stream') return;
    if (e.withheld) return e.kind === 'task' ? this.fitAgain() : undefined;
    // Under Hide it doesn't say who. The list has them all.
    if (e.kind === 'member') return this.readPeople();
    if (e.kind === 'task' && !this.tasks.has(e.ref)) {
      // One the board had no room for, unless all of it is here because it is new.
      if (this.omitted || !e.data.title || !e.data.status) return this.fitAgain();
    }
    if (e.kind === 'task') this.taskChanges++;
    return super.apply(e);
  }
  /** Reads the board again soon, for which tasks fit now and how many don't. One that can't be read
   *  now stays owed, and is read once the stream is live again. */
  private fitAgain() {
    this.owed = true;
    // One read at a time: an older answer can't come after a newer one.
    this.refit ??= setTimeout(async () => {
      if (this.state === 'live' && this.owed) await this.fit();
      this.refit = undefined;
      if (this.owed && this.state === 'live' && !this.stopped) this.fitAgain();
    }, REFIT_WAIT);
  }
  private async fit() {
    const era = this.era;
    // A change from here on may come after what is read, and is owed again.
    this.owed = false;
    try {
      const t = await this.call('GET', '/tasks');
      if (this.stopped || era !== this.era) return;
      // What came by itself since that was read is newer than it.
      const newer = [...this.tasks].filter(([, task]) => task.seq > t.seq);
      this.tasks = new Map([...t.tasks.map((task: { id: string }) => [task.id, task] as const), ...newer]);
      this.taskChanges++;
      this.env.changed();
    } catch { if (era === this.era) this.owed = true; }
  }

  protected override beat(ws: WebSocket) { if (this.connected) ws.send('{"type":"ping"}'); }
  protected override unsigned(error: unknown) {
    // Only a sign-in that is over needs its person. A service out of reach is asked again.
    if ((error as { kind?: string })?.kind === 'auth') { this.over('sign-in'); this.env.changed(); }
    else { this.lost(); this.retry(); this.env.changed(); }
  }
  /** The project on screen gets nothing new for now. */
  private lost() { if (this.state !== 'opening' && this.state !== 'paused') this.set('reconnecting'); }

  protected override closed(code: number) {
    this.socket = null; this.connected = false; clearInterval(this.heartbeat);
    if (this.stopped) return;
    this.lost();
    const over: Record<number, StreamState> = { 4003: 'removed', 4010: 'ended', 4014: 'members-only' };
    if (code === 4012 && this.hasSignIn() && !this.stream.signedIn) { this.stream.signedIn = true; this.connect(); }
    else if ((code === 4012 || code === 4002) && this.stream.signedIn && !this.renewed) {
      this.renewed = true;
      this.stream.refreshSignIn().then(() => this.connect(), (e) => { this.renewed = false; this.unsigned(e); });
    } else if (code === 4012 || code === 4002) this.over('sign-in');
    else if (over[code]) this.over(over[code]);
    else if (code === 4017 || code === 4011) {
      this.set(code === 4017 ? 'paused' : 'full');
      // Someone who came to a full stream tries again themselves; one with the project here gets back by itself.
      if (code === 4017 || this.loaded) this.timer = setTimeout(() => this.connect(), PAUSED_RETRY);
    } else this.retry();
    this.env.changed();
  }
  private over(state: StreamState) { this.set(state); this.stop(); }
  override stop() { clearTimeout(this.refit); super.stop(); }

  protected override name(id: string) { return this.people.get(id)?.name || (id.startsWith('hidden-') ? HIDDEN_NAME : super.name(id)); }
  protected override agents() {
    const wrote = [...this.said.values()].flatMap((e) => (e.agent ? [{ name: e.agent, owner: e.by }] : []));
    // Whose each is isn't known under Hide, so one agent is one name.
    return [...new Map(wrote.map((a) => [a.owner.startsWith('hidden-') ? a.name : `${a.owner}/${a.name}`, a])).values()];
  }
  override async bead(id: string): Promise<BeadDetail> {
    const { task } = await this.call<{ task: Json }>('GET', `/tasks/${encodeURIComponent(id)}`);
    const { seq: _seq, ...bead } = task;
    return { bead: bead as BeadDetail['bead'], comments: [] };
  }

  override view(): GuestView {
    const v = super.view();
    return { ...v, stream: true, server: { ...v.server!, mine: false }, omitted_beads: this.omitted };
  }
}
