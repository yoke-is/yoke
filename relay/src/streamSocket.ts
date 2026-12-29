// What a live stream's viewers reach on the server: the stream's reads and its socket. A viewer is no
// member of the project: the link's token opens the stream, a members' stream needs a member's
// sign-in as well, and everything sent comes from the stream's projection (./streamView.ts). A
// viewer can send nothing but `watch`, `attach` and a ping, and no read of theirs changes anything.
import { ClerkUnavailable, NotItsWord, verifyToken, type ClerkEnv, type Verified } from "./clerk";
import { pastSignIn } from "./body";
import { type Event, type ProjectLog, Refused } from "./projectLog";
import { type Context, type Person, StreamView } from "./streamView";
import { openStream, tokenHash, type OpenStream } from "./streams";

/** Viewers one stream may have at once. */
export const VIEWERS_MAX = 100;
/** Sockets that may be open in a room without having shown a stream's token yet, and from one address. */
export const WAITING_MAX = 200;
export const WAITING_PER_ADDRESS = 20;
/** The longest a token and a sign-in may take to check. */
const CHECK_MS = 20_000;

/** Why a stream's socket is closed. Each is one the viewer's page may see. */
export const CLOSE = {
  /** A member's sign-in ran out: they connect again with a new one. */
  expired: 4002,
  /** They were taken out of the project, or left it. */
  removed: 4003,
  /** Stopped, over, deleted, never there, or opened with the wrong token: the viewer can't tell which. */
  ended: 4010,
  full: 4011,
  signIn: 4012,
  unavailable: 4013,
  membersOnly: 4014,
  /** No `watch` came in time. */
  silent: 4015,
  paused: 4017,
  /** Too many are connecting just now, or a frame no viewer sends. */
  busy: 1013,
  refused: 1008,
  failed: 1011,
} as const;

type Ending = { code: number; reason: string; status: number; error: string };
const ENDED: Ending = { code: CLOSE.ended, reason: "ended", status: 404, error: "ended" };
const PAUSED: Ending = { code: CLOSE.paused, reason: "paused", status: 423, error: "paused" };
const SIGN_IN: Ending = { code: CLOSE.signIn, reason: "sign in", status: 401, error: "sign_in" };
const MEMBERS_ONLY: Ending = { code: CLOSE.membersOnly, reason: "members only", status: 403, error: "members_only" };
const EXPIRED = { code: CLOSE.expired, reason: "token expired" };
const FAILED = { code: CLOSE.failed, reason: "failed" };
const UNAVAILABLE: Ending = { code: CLOSE.unavailable, reason: "identity unavailable", status: 503, error: "identity_unavailable" };

/** Kept on a viewer's socket, so it survives hibernation. */
export interface Viewer {
  id: string;
  /** `waiting`: no token shown yet. `checking`: it is being checked. `behind`: being sent what it
   *  missed, up to `since`. `live`: sent each event as it happens. */
  at: "waiting" | "checking" | "behind" | "live";
  address: string;
  since: number;
  /** Who a members' stream let in. */
  who?: Verified;
}
type Attachment = { deadline: number; closed?: true; stream?: Viewer };

/** What the room gives its streams. */
export interface StreamRoom {
  sql: SqlStorage;
  env: ClerkEnv;
  sockets(): WebSocket[];
  /** The project's log, or null once the room has none to show. */
  log(): ProjectLog | null;
  /** The project's name and everyone let in, as they are now. */
  people(): { host: Person; members: Person[]; project: string };
  /** Whether someone is in the project now, as the room's own records have it. */
  admitted(user: string): boolean;
  /** Clerk's word on them, as every member's request asks it. Throws ClerkUnavailable. */
  person(user: string, issuer: string): Promise<unknown>;
  /** Whether the project's creator deleted their account. */
  gone(): Promise<boolean>;
  schedule(): Promise<void>;
  /** How long an answer about a membership is good for, and when it was last asked. */
  checkAgain(user: string, now: number): number;
  shut(ws: WebSocket, code: number, reason: string): void;
  post(ws: WebSocket, text: string): void;
}

/** A viewer's ping and its answer, which the runtime gives by itself without waking the room. */
export const PING = '{"type":"ping"}';
export const PONG = '{"type":"pong"}';
/** Tells a viewer that the channels it can read may be others now. */
const CHANNELS = '{"type":"channels"}';

const json = (body: unknown, status = 200) => Response.json(body, { status });
const attachmentOf = (ws: WebSocket) => ws.deserializeAttachment() as Attachment;

/** Whether two hashes are the same, in a time that doesn't tell where they differ. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const hashOf = async (token: unknown) => (typeof token === "string" && /^[0-9a-f]{64}$/.test(token) ? tokenHash(token) : "");

export class StreamSockets {
  private views = new Map<string, StreamView>();
  /** The channels each stream's viewers can read, as last told. */
  private channels = new Map<string, string>();

  constructor(private room: StreamRoom) {}

  private viewers(): { ws: WebSocket; att: Attachment; viewer: Viewer }[] {
    return this.room.sockets().flatMap((ws) => {
      const att = attachmentOf(ws);
      return att.stream && !att.closed && ws.readyState === WebSocket.OPEN ? [{ ws, att, viewer: att.stream }] : [];
    });
  }
  private watching(id: string) {
    return this.viewers().filter(({ viewer }) => viewer.id === id && (viewer.at === "live" || viewer.at === "behind"));
  }
  /** How many watch stream `id` now. */
  count(id: string): number {
    return this.watching(id).length;
  }

  /** The stream as it is now for whoever holds the token hashed as `hash`, or why they get nothing. */
  private open(id: string, hash: string): OpenStream | Ending {
    const row = openStream(this.room.sql, id, Date.now());
    if (!row || !same(row.token_hash, hash) || !this.room.log()) return ENDED;
    return row.state === "paused" ? PAUSED : row;
  }

  /** Lets in whoever shows `token` and, on a members' stream, a member's sign-in. Everything is read
   *  again after each wait, so a Stop, a pause, a narrowing or a removal that landed meanwhile counts. */
  private async admit(id: string, token: unknown, auth: unknown): Promise<{ row: OpenStream; who?: Verified } | Ending> {
    const hash = await hashOf(token);
    const first = this.open(id, hash);
    if ("code" in first) return first;
    if (await this.room.gone()) return ENDED;
    let who: Verified | null = null;
    if (first.visibility === "members") {
      who = await verifyToken(auth, this.room.env);
      if (!who) return SIGN_IN;
      try {
        if (!this.room.admitted(who.user) || !(await this.room.person(who.user, who.issuer))) return MEMBERS_ONLY;
      } catch (e) {
        if (e instanceof ClerkUnavailable) return UNAVAILABLE;
        throw e;
      }
    }
    const row = this.open(id, hash);
    if ("code" in row) return row;
    if (row.visibility === "members") {
      if (!who) return SIGN_IN;
      if (!this.room.admitted(who.user)) return MEMBERS_ONLY;
    }
    return { row, ...(who && { who }) };
  }

  private view(id: string): StreamView {
    let view = this.views.get(id);
    if (!view) this.views.set(id, (view = new StreamView(this.room.log()!, id)));
    return view;
  }
  private context(row: OpenStream): Context {
    return { level: row.level, ...this.room.people() };
  }

  /** `GET …/streams/<id>/<path>`: one of the stream's reads. */
  async read(request: Request, id: string, path: string): Promise<Response> {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const admitted = await this.admit(id, request.headers.get("x-yoke-stream"), request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1]);
    if ("code" in admitted) return json({ error: admitted.error }, admitted.status);
    const view = this.view(id);
    const ctx = this.context(admitted.row);
    try {
      if (path === "tasks") return json(view.tasks(ctx));
      if (path === "channels") return json(view.channels(ctx));
      if (path === "members") return json(view.members(ctx));
      const task = /^tasks\/([\w.-]+)$/.exec(path);
      if (task) return json(view.taskWithChanges(ctx, task[1]));
      const channel = /^channels\/([\w-]+)\/messages$/.exec(path);
      if (channel) {
        const before = Number(new URL(request.url).searchParams.get("before") ?? Number.MAX_SAFE_INTEGER);
        if (!Number.isSafeInteger(before) || before < 0) return json({ error: "bad_before" }, 400);
        return json(view.messages(ctx, channel[1], before));
      }
      return json({ error: "not_found" }, 404);
    } catch (e) {
      if (e instanceof Refused) return json({ error: e.code }, e.status);
      throw e;
    }
  }

  /** Whether another socket may connect before showing a token. */
  hasRoom(address: string): boolean {
    const waiting = this.viewers().filter(({ viewer }) => viewer.at === "waiting" || viewer.at === "checking");
    return waiting.length < WAITING_MAX && waiting.filter(({ viewer }) => viewer.address === address).length < WAITING_PER_ADDRESS;
  }

  async message(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = attachmentOf(ws);
    const viewer = att.stream!;
    let m: Record<string, unknown> | null = null;
    if (typeof message === "string" && !pastSignIn(message)) {
      try {
        m = JSON.parse(message);
      } catch {
        // Refused below.
      }
    }
    const watching = viewer.at === "live" || viewer.at === "behind";
    if (m?.type === "attach" && watching) {
      const row = openStream(this.room.sql, viewer.id, Date.now());
      if (!row) return this.room.shut(ws, ENDED.code, ENDED.reason);
      // While it is paused nothing goes out; the Resume sends the next page.
      if (viewer.at === "behind" && row.state === "live") this.catchUp(ws, att, row);
      return;
    }
    if (m?.type !== "watch" || viewer.at !== "waiting") return this.room.shut(ws, CLOSE.refused, "viewers send nothing else");

    viewer.at = "checking";
    // A restart during the check leaves this socket as it is, and the alarm then closes it.
    att.deadline = Date.now() + CHECK_MS;
    ws.serializeAttachment(att);
    await this.room.schedule();
    let admitted: Awaited<ReturnType<StreamSockets["admit"]>>;
    try {
      admitted = await this.admit(viewer.id, m.token, m.auth);
    } catch (e) {
      console.error(`stream: a viewer couldn't be checked (${e instanceof Error ? e.name : "error"})`);
      return this.room.shut(ws, FAILED.code, FAILED.reason);
    }
    if (attachmentOf(ws).closed) return;
    if ("code" in admitted) return this.room.shut(ws, admitted.code, admitted.reason);
    if (this.count(viewer.id) >= VIEWERS_MAX) return this.room.shut(ws, CLOSE.full, "full");
    const { row, who } = admitted;
    const head = this.room.log()!.head();
    // Without a number of its own a viewer holds nothing yet: it reads the project after `hello`.
    const since = typeof m.since === "number" && Number.isSafeInteger(m.since) && m.since >= 0 ? Math.min(m.since, head) : head;
    Object.assign(viewer, { since, ...(who && { who }) });
    const ctx = this.context(row);
    this.room.post(ws, JSON.stringify({ type: "hello", stream: viewer.id, name: this.view(viewer.id).project(ctx).name, host: ctx.host.id, level: row.level, visibility: row.visibility, state: row.state }));
    this.catchUp(ws, att, row, ctx);
    await this.room.schedule();
  }

  /** Sends the next page of what a viewer missed. `truncated` says some of it is too old to send, so
   *  the viewer reads the project again. */
  private catchUp(ws: WebSocket, att: Attachment, row: OpenStream, ctx = this.context(row)) {
    const viewer = att.stream!;
    const from = viewer.since;
    const page = this.view(viewer.id).since(ctx, from);
    if (page.truncated) this.room.post(ws, '{"type":"truncated"}');
    for (const event of page.events) this.room.post(ws, JSON.stringify({ type: "event", ...event }));
    // One of these may have closed a channel to viewers, whose own event they aren't sent.
    if (page.seq > from) this.room.post(ws, CHANNELS);
    viewer.since = page.seq;
    viewer.at = page.more ? "behind" : "live";
    ws.serializeAttachment(att);
    this.room.post(ws, JSON.stringify({ type: page.more ? "more" : "live", seq: page.seq }));
  }

  /** An event of the project's log, as it happens, to everyone watching a stream that may see it. */
  tell(event: Event) {
    const ids = new Set(this.viewers().map(({ viewer }) => viewer.id));
    if (event.kind === "stream") return ids.has(event.ref) ? this.changed(event.ref, event.seq) : undefined;
    for (const id of ids) {
      const row = openStream(this.room.sql, id, Date.now());
      if (!row) this.end(id);
      if (!row || row.state === "paused") continue;
      const live = this.watching(id).filter(({ viewer }) => viewer.at === "live").map(({ ws }) => ws);
      if (!live.length) continue;
      try {
        const seen = this.view(id).live(this.context(row), event);
        const text = JSON.stringify({ type: "event", ...seen });
        if (seen) for (const ws of live) this.room.post(ws, text);
        else if (event.kind === "channel" || event.kind === "channel_left") this.tellChannels(id, live);
        this.channels.set(id, this.readable(id));
      } catch (e) {
        // The write itself is stored. Whoever watches connects again and is sent what they missed.
        console.error(`stream: an event wasn't sent (${e instanceof Error ? e.name : "error"})`);
        for (const ws of live) this.room.shut(ws, FAILED.code, FAILED.reason);
      }
    }
  }

  private readable(id: string): string {
    return JSON.stringify(this.room.log()!.channels(this.view(id).user).map((c) => c.id));
  }
  /** A channel viewers could read is gone or private now. Its own event is for its people alone, so
   *  viewers are only told to read the channels again. */
  private tellChannels(id: string, live: WebSocket[]) {
    if (this.channels.get(id) !== this.readable(id)) for (const ws of live) this.room.post(ws, CHANNELS);
  }

  /** The stream was changed, paused, resumed or ended by the event numbered `seq`. */
  private changed(id: string, seq: number) {
    const row = openStream(this.room.sql, id, Date.now());
    if (!row) return this.end(id);
    const state = JSON.stringify({ type: "state", state: row.state, visibility: row.visibility, level: row.level });
    // The same for everyone here, and it reads every socket of the room.
    const ctx = this.context(row);
    const now = Date.now();
    for (const { ws, att, viewer } of this.watching(id)) {
      const { who } = viewer;
      const why = row.visibility !== "members" ? null : !who ? SIGN_IN : who.exp <= now ? EXPIRED : this.room.admitted(who.user) ? null : MEMBERS_ONLY;
      if (why) {
        this.room.shut(ws, why.code, why.reason);
        continue;
      }
      this.room.post(ws, state);
      // Up to here it has everything. What happens during a pause reaches it at the Resume.
      if (row.state === "paused" && viewer.at === "live") {
        viewer.since = seq;
        viewer.at = "behind";
        ws.serializeAttachment(att);
      } else if (row.state === "live" && viewer.at === "behind") this.catchUp(ws, att, row, ctx);
    }
  }

  /** Closes everyone on stream `id`, or on every stream. */
  end(id?: string) {
    for (const { ws, viewer } of this.viewers()) if (id === undefined || viewer.id === id) this.room.shut(ws, ENDED.code, ENDED.reason);
    if (id === undefined) {
      this.views.clear();
      this.channels.clear();
    } else {
      this.views.delete(id);
      this.channels.delete(id);
    }
  }

  /** Someone is no longer in the project: whatever they watched as a member closes. */
  removed(user: string) {
    for (const { ws, viewer } of this.viewers()) if (viewer.who?.user === user) this.room.shut(ws, CLOSE.removed, "revoked");
  }

  /** When something here is next due: a socket's time to show its token, a stream's end, a member's sign-in
   *  running out or their membership to be asked again. */
  due(now: number): number {
    let next = Infinity;
    const ends = new Map<string, OpenStream | undefined>();
    for (const { att, viewer } of this.viewers()) {
      if (viewer.at !== "live" && viewer.at !== "behind") {
        next = Math.min(next, att.deadline);
        continue;
      }
      if (!ends.has(viewer.id)) ends.set(viewer.id, openStream(this.room.sql, viewer.id, now));
      const row = ends.get(viewer.id);
      next = Math.min(next, row?.ends_at ?? now);
      if (row?.visibility === "members" && viewer.who) next = Math.min(next, viewer.who.exp, this.room.checkAgain(viewer.who.user, now));
    }
    return next;
  }

  /** Closes what is out of time. Nothing here waits. Answers who watches as a member, and under which
   *  issuer, for `recheck`. */
  close(now: number): Map<string, string> {
    const members = new Map<string, string>();
    for (const { ws, att, viewer } of this.viewers()) {
      if (viewer.at !== "live" && viewer.at !== "behind") {
        const why = viewer.at === "waiting" ? { code: CLOSE.silent, reason: "no watch" } : FAILED;
        if (att.deadline <= now) this.room.shut(ws, why.code, why.reason);
        continue;
      }
      const row = openStream(this.room.sql, viewer.id, now);
      if (!row) this.end(viewer.id);
      else if (row.visibility === "members" && viewer.who) {
        if (viewer.who.exp <= now) this.room.shut(ws, EXPIRED.code, EXPIRED.reason);
        else members.set(viewer.who.user, viewer.who.issuer);
      }
    }
    return members;
  }

  /** Asks again whether `members` are still in the project, and closes what those who aren't watch. */
  async recheck(members: Map<string, string>): Promise<void> {
    for (const [user, issuer] of members) {
      let end = MEMBERS_ONLY;
      try {
        if (await this.room.person(user, issuer)) continue;
      } catch (e) {
        if (e instanceof NotItsWord) end = UNAVAILABLE;
        // Clerk is unreachable: whoever was let in stays until it answers.
        else if (e instanceof ClerkUnavailable) continue;
        else throw e;
      }
      for (const { ws, viewer } of this.viewers()) if (viewer.who?.user === user) this.room.shut(ws, end.code, end.reason);
    }
  }
}
