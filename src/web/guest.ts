import { encode as encodeBytes, parseKey, validId, seal, open } from './seal';
import { parseInvitePath } from '../invitePath';
import { BrowserStore, RoomChangedError, takeFallback, type RoomRecord, type Pending } from './store';
import { askBody, isKeywrap, unwrap } from './keywrap';
import { isLibrary, LibraryAsks, LIBRARY_OFFLINE, type LibraryAsk } from './library';
import { channelRefusal, channelsView, readsDue, readsFrame, takeHandout, takePrivate } from './channels';
import { GENERAL } from '../channelsLogic';
import type { Member } from '../room';
import { heardFrom, readOwnerReport, withReport, type OwnerHeard, type OwnerWord, type SharedOwnerAgent } from '../ownerAgentsLogic';
import type { Part } from '../canvas/canvasSync';
import type { Seen } from '../canvas/presence';
import { isCanvasCursor, isCanvasCursorFromHost, isCanvasPart } from '../canvas/wire';

const MEMBER_ASK_TIMEOUT = 20_000;
const MEMBER_NO_ANSWER = "The host's Yoke didn't answer. It has to be open and online for this; try again.";
const MEMBER_OWNER_ONLY = "Only an Owner can see who's here.";
type MemberAck = { status?: unknown; reply?: unknown; error?: unknown };
/** A connection that ends this soon after the host was told something may have lost it. */
const READS_SURE = 10_000;
/** The id of the sealed presence that tells the host's app this tab came, so it says it is here at
 *  once. It starts like a Library part's: the relay passes a guest's presence with that start to
 *  the host alone (`GUEST_HERE` in src-tauri/src/room.rs). */
export const GUEST_HERE = 'lib-here';
const CANVAS_INBOX_MAX = 400;
const canvasSealId = (part: Part) => part.id + '-' + part.part;
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const decode = (value: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(value));

function encodeSend({ text, context, cook, channel }: Pending) {
  return new TextEncoder().encode(JSON.stringify({ text, context: context || undefined, cook, channel }));
}

export function parseLink(link: string, defaultRelay: string, trusted: string[], strictRelay = false) {
  const bad = () => new Error("That isn't a Yoke invite link. Paste the whole link the host sent.");
  const [head, fragment] = link.trim().split('#');
  if (!fragment) throw bad();
  let relay: string, path: string;
  if (head.startsWith('yoke://')) { relay = defaultRelay.replace(/\/$/, ''); path = head.slice(7); }
  else {
    const m = /^(https?):\/\/([^/]+)\/(.*)$/.exec(head);
    if (!m || m[2].includes('@')) throw bad();
    const host = m[2].split(':')[0], octets = host.split('.').map(Number);
    const privateHost = host === 'localhost' || (octets.length === 4 && octets.every(n => Number.isInteger(n) && n >= 0 && n < 256) && (octets[0] === 127 || octets[0] === 10 || (octets[0] === 192 && octets[1] === 168) || (octets[0] === 172 && octets[1] >= 16 && octets[1] < 32) || (octets[0] === 100 && octets[1] >= 64 && octets[1] < 128)));
    if (m[1] === 'http' && !privateHost) throw new Error("This invite link isn't secure (http). Ask the host for an https link.");
    relay = `${m[1]}://${m[2]}`; path = m[3];
  }
  const field = (key: string) => fragment.split('&').find(v => v.startsWith(`${key}=`))?.slice(key.length + 1) ?? '';
  // r= is a role hint; only relay= names the original transport.
  const named = fragment.split('&').filter(v => v.startsWith('relay=')).map(v => v.slice(6)).find(Boolean)?.replace(/\/$/, '').toLowerCase();
  if (named && (strictRelay || trusted.includes(named))) relay = named;
  if (!trusted.includes(relay)) throw new Error('This invite names an untrusted server. Ask the host for a new link.');
  const invite = parseInvitePath('/' + path.replace(/\/+$/, ''));
  if (!invite) throw bad();
  const room = invite.room.toLowerCase();
  const key = field('k'), secret = field('i'), token = field('w');
  // A single-use invite carries a one-time token in place of the room key: the guest asks the
  // host's app for the key with it, and gets it at the host's Admit.
  const keyless = !key && !!parseKey(token);
  if (!(keyless || parseKey(key)) || !validId(secret)) throw new Error("This invite link is damaged: its key doesn't read. Ask the host to copy it again.");
  let projectName = invite.project ?? '';
  try { projectName = decodeURIComponent(field('n')) || projectName; }
  catch { /* Use the project from the path if the legacy name is damaged. */ }
  projectName = projectName.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 120);
  return { room, relay, key, secret, ...(keyless ? { key_token: token } : {}), ...(projectName ? { projectName } : {}) };
}
const ASK_EVERY = 2 * 60 * 60 * 1000;
/** An Owner's report on their own agents: its part id, and how many from one person are opened in
 *  how long, as `GAP` and `BURST` in src-tauri/src/owner_status.rs. */
const OWNER_PART = 'owner-agents';
const OWNER_GAP = 5_000;
const OWNER_BURST = 4;
export function takeFragment(location: Pick<Location, 'href' | 'hash'>, history: Pick<History, 'replaceState'>) {
  if (!location.hash) return null;
  const link = location.href; history.replaceState(null, '', link.split('#')[0]); return link;
}
export interface GuestEnv {
  fetch: typeof fetch; token: (refresh?: boolean) => Promise<string>; socket: (url: string) => WebSocket;
  persist: () => Promise<unknown>; changed: () => void; stale: () => void; now: () => number;
  forgotten?: (room: string, joinId?: string) => void;
  canvasChanged?: (room: GuestRoom) => void;
  /** Hello turned this connection's pending invite into a membership. */
  joined?: (room: GuestRoom) => void;
}
export class GuestRoom {
  socket: WebSocket | null = null; connected = false; host: string | null = null; hostSeen = 0;
  removed = false; deleted = false; left_org = false; problem: string | null = null;
  private stopped = false; private backoff = 1000; private timer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>; private heard = 0; private sent = new Set<string>();
  private frames = Promise.resolve(); private rejoin = false; private recovered = false;
  private memberRequests = new Map<string, { key: Uint8Array; finish: (result: Member[] | Error) => void }>();
  private library = new LibraryAsks();
  private dmRelay = false; private readsLost = false;
  private canvasParts: Part[] = [];
  private canvasCursors = new Map<string, Seen>();
  private canvasResync = false;
  // The chat checkpoint is shared across tabs, but each tab has its own Yjs documents.
  private canvasSeq = 0;
  // The latest word on each Owner's agents, in memory only: never written to storage.
  private ownerWords = new Map<string, OwnerWord[]>();
  private ownerOpened = new Map<string, number[]>();
  constructor(readonly store: BrowserStore, readonly sub: string, public record: RoomRecord, readonly env: GuestEnv) {}
  private stoppedWriting(error: unknown) {
    const { room, join_id } = this.record;
    this.stop();
    if (!(error instanceof RoomChangedError)) { this.env.stale(); throw error; }
    this.env.forgotten?.(room, join_id);
  }
  private async save(mutate?: (room: RoomRecord) => void) {
    let badFrame = false;
    try {
      this.record = await this.store.updateRoom(this.sub, this.record, mutate && (record => {
        try { mutate(record); } catch (e) { badFrame = true; throw e; }
      }));
      return true;
    } catch (e) { if (badFrame) throw e; this.stoppedWriting(e); return false; }
  }
  async redeem() {
    const token = await this.env.token();
    // Redeeming means the relay holds no membership from the saved invite, so a newer one goes instead.
    if (!await this.save(takeFallback)) throw new RoomChangedError();
    const pending = this.record;
    if (!pending.secret) return;
    const r = await this.env.fetch(`${pending.relay}/api/rooms/${pending.room}/redeem`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ invite: pending.secret, name: pending.name }) });
    if (!r.ok) {
      if (r.status === 403 || r.status === 410) await this.store.removePending(this.sub, pending);
      const code = await r.json().then(v => v?.error).catch(() => '');
      const message = code === 'removed' ? "The host removed you, and this link can't let you back in. Ask them for a new one." : code === 'not_member' ? "This link can't let your Yoke account in. Ask the host for a new link." : r.status === 410 ? 'This invite has expired. Ask the host for a new link.' : r.status === 403 ? "This invite was already used, or isn't valid. Ask the host for a new link." : "Yoke couldn't join this project just now. Try again.";
      throw new Error(message);
    }
    const reply = await r.json();
    if (typeof reply.member !== 'string' || typeof reply.name !== 'string') throw new Error("Yoke couldn't join this project just now. Try again.");
    try {
      this.record = await this.store.commitJoin(this.sub, pending, { access: reply.role, admitted: !!reply.admitted, member: reply.member, name: reply.name });
    } catch (e) { this.stoppedWriting(e); throw e; }
    await this.env.persist();
  }
  async connect(refresh = false) {
    if (this.stopped) return;
    try {
      if (!await this.save()) return;
      const token = await this.env.token(refresh);
      if (this.stopped || !await this.save() || this.stopped) return;
      const ws = this.env.socket(`${this.record.relay.replace(/^http/, 'ws')}/api/rooms/${this.record.room}/ws`);
      this.socket = ws; this.heard = this.env.now(); this.sent.clear();
      ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token, since: this.record.last_seq ?? 0 }));
      // A frame left over from a socket given up for the key's rejoin waits for the relay's replay.
      ws.onmessage = e => { if (ws === this.socket) this.heard = this.env.now(); this.frames = this.frames.then(() => ws === this.socket ? this.onFrame(JSON.parse(String(e.data))) : undefined).catch(() => { if (!this.stopped) { this.problem = 'Messages could not be opened. Ask the host for a new link.'; this.env.changed(); } }); };
      const ended = (code: number, reason = '') => { ws.onclose = null; this.socket = null; this.connected = false; clearInterval(this.heartbeat); void this.closed(code, reason); };
      ws.onclose = e => ended(e.code, e.reason);
      ws.onerror = () => ws.close();
      this.heartbeat = setInterval(() => {
        // Web browsers cannot send protocol ping frames. Reconnect after silence to probe the relay.
        // On a dead network close() waits for an answer that can't come (Chrome waits a minute), so don't wait for it.
        if (this.env.now() - this.heard >= 60000) { ended(1006); ws.close(); return; }
        // A guest let in by the relay hears the host and never reconnects, so it asks again from here.
        if (this.connected && this.waiting()) void this.ask().catch(() => {});
        else void this.sayReads().catch(() => {});
        this.env.changed();
      }, 20000);
    } catch { this.retry(refresh); }
  }
  private retry(refresh = false) {
    if (this.stopped || this.removed) return;
    this.timer = setTimeout(() => void this.connect(refresh), this.backoff); this.backoff = Math.min(30000, this.backoff * 2);
  }
  async closed(code: number, reason = '') {
    this.cancelMemberRequests();
    this.library.disconnected();
    if (Math.abs(this.env.now() - (this.record.reads_said ?? -Infinity)) < READS_SURE) this.readsLost = true;
    this.env.changed();
    if (this.stopped) return;
    // The key came: connect again at once, so the relay replays what came while waiting for it.
    if (this.rejoin) { this.rejoin = false; void this.connect(); return; }
    if ((code === 4003 || (code === 4001 && reason === 'unauthorized')) && this.record.secret) {
      try { await this.redeem(); this.retry(); } catch (e) { this.problem = (e as Error).message; this.env.changed(); } return;
    }
    if (code === 4005 || code === 4004 || code === 4003 || (code === 4001 && reason === 'unauthorized')) {
      this.library.stop(); this.removed = true; this.deleted = code === 4005; this.left_org = code === 4004; this.env.changed(); return;
    }
    this.retry(code === 4002 || code === 4013);
  }
  async onFrame(f: Record<string, any>) {
    if (this.stopped) return;
    if (f.type === 'hello') {
      this.connected = true; this.backoff = 1000; this.host = typeof f.host === 'string' ? f.host : null;
      this.dmRelay = f.dm === true;
      const admitted = !!f.admitted; if (admitted && !this.record.admitted) this.sent.clear();
      let finishedJoin = false;
      if (!await this.save(record => {
        // The host may have forgotten it with the last time this person was in.
        if (admitted && !record.admitted) delete record.reads_said;
        record.admitted = admitted; record.access = f.access; record.member = f.member;
        if (f.access === 'viewer') for (const pending of record.outbox ?? []) {
          if (!pending.ack) pending.ack = { status: 'refused', error: 'Viewers can read this project but cannot send messages.' };
        }
        finishedJoin = !!record.secret;
        delete record.secret; delete record.fallback;
      })) return;
      if (this.record.access !== 'owner' || !this.record.admitted) this.cancelMemberRequests();
      if (finishedJoin) await this.env.persist();
      await this.ask(); await this.flush(); await this.sayReads(); this.env.changed();
      const ws = this.stopped ? undefined : await this.roomSocket();
      if (ws && ws === this.socket) {
        const here = seal(parseKey(this.record.key)!, 'guest', 'presence', this.record.room, GUEST_HERE, encode({}));
        try { ws.send(JSON.stringify({ v: 1, type: 'presence', body: here })); } catch { /* the next connection says it again */ }
      }
      if (!this.stopped && this.record.admitted && !this.waiting()) {
        this.canvasResync = true;
        this.env.canvasChanged?.(this);
      }
      if (finishedJoin) this.recovered = true;
      this.settle();
      return;
    }
    if (f.type === 'presence' && typeof f.from === 'string' && f.from !== this.host && String(f.body).startsWith(`${OWNER_PART}.`)) {
      this.onOwnerReport(f.from, String(f.body)); return;
    }
    if (!this.host || f.from !== this.host) return;
    if (f.type === 'yjs') { await this.onCanvasPart(f.body, f.seq); return; }
    // Before the checks below: each tab keeps its own words, whichever tab stores the list.
    if (f.type === 'agents') this.forgetUnlisted(String(f.body));
    if (f.seq !== undefined && f.seq <= (this.record.last_seq ?? 0)) {
      // An ack this tab already has, from storage, can still be the last one a recovery waited for.
      if (f.type === 'ack' && this.recovered && !this.stopped && await this.save()) this.settle();
      // Another tab stored it, and a read of the store since brought it here.
      this.env.changed();
      return;
    }
    if (!['event', 'beads', 'agents', 'presence', 'ack', 'registry', 'dm', 'channel'].includes(f.type)) return;
    if (isKeywrap(String(f.body))) { await this.onKey(String(f.body), f.seq); return; }
    if (f.type === 'presence') {
      if (!this.waiting()) {
        const key = parseKey(this.record.key)!;
        if (isLibrary(String(f.body))) { this.library.take(key, this.record.room, this.record.member ?? '', f.body); this.hearHost(); return; }
        const opened = open(key, 'host', f.type, this.record.room, f.body);
        if (opened.id === 'cursor') { this.onCanvasCursor(opened.plain); return; }
        if (opened.id === 'host') this.library.heartbeat((decode(opened.plain) as { libraryUnicast?: unknown } | null)?.libraryUnicast === true);
      }
      this.hearHost(); this.env.changed(); return;
    }
    let applied = false;
    let memberReply: { id: string; ack: MemberAck } | undefined;
    // Merge each frame with the stored row so another tab's queued text is never replaced.
    const saved = await this.save(record => {
      // Not readable yet. The relay replays from last_seq after the key comes.
      if (record.key_ask || (f.seq !== undefined && f.seq <= (record.last_seq ?? 0))) return;
      if (f.type === 'dm') {
        if (!record.admitted || !takeHandout(record, this.host!, String(f.body))) return;
      } else if (f.type === 'channel') takePrivate(record, String(f.body));
      else {
        const opened = open(parseKey(record.key)!, 'host', f.type, record.room, f.body);
        const body = JSON.parse(new TextDecoder().decode(opened.plain));
        if (f.type === 'registry') {
          // Replay on every admission, independently of the chat cursor and host heartbeat.
          if (record.admitted && !this.removed) { record.registry = body; applied = true; }
          return;
        }
        if (f.type === 'event' && /^e\d+$/.test(opened.id)) (record.events ??= {})[opened.id] ??= body;
        if (f.type === 'beads') record.beads = body;
        if (f.type === 'agents') record.agents = body;
        if (f.type === 'ack' && body.id === opened.id) {
          const pending = record.outbox?.find(p => p.id === body.id);
          if (pending) pending.ack = body.ack;
          if (this.memberRequests.has(opened.id)) memberReply = { id: opened.id, ack: body.ack };
        }
      }
      const shown = new Set(Object.values(record.events ?? {}).map(e => (e as { id?: string }).id));
      if (record.outbox) record.outbox = record.outbox.filter(p => p.ack?.status !== 'sent' || !shown.has(p.ack.message));
      if (typeof f.seq === 'number') record.last_seq = f.seq;
      applied = true;
    });
    // Another tab may have stored this ack already.
    if (saved && f.type === 'ack') this.settle();
    // Another tab stored it first: the save brought it here, and this tab still has to show it.
    if (saved && !applied) this.env.changed();
    if (!saved || !applied) return;
    if (memberReply) this.receiveMemberReply(memberReply.id, memberReply.ack);
    if (f.type !== 'registry' && f.type !== 'dm') this.hearHost();
    this.env.changed();
  }
  /** Tells the bridge a join this connection finished needs it no longer: the key came and every
   * queued message reached the relay. The bridge stops this room, so a later call does nothing. */
  private settle() {
    if (this.recovered && !this.stopped && !this.waiting() && !(this.record.outbox ?? []).some(p => !p.ack)) this.env.joined?.(this);
  }
  private hearHost() {
    const now = this.env.now();
    const wasOnline = now - this.hostSeen < 45000;
    this.hostSeen = now;
    return wasOnline;
  }
  private async onCanvasPart(body: string, seq: number | undefined) {
    if (this.waiting() || (seq !== undefined && seq <= this.canvasSeq)) return;
    let part: Part;
    try {
      const opened = open(parseKey(this.record.key)!, 'host', 'yjs', this.record.room, body);
      const value = decode(opened.plain);
      if (!isCanvasPart(value) || opened.id !== canvasSealId(value)) return;
      part = value;
    } catch { return; }
    if (!await this.save() || this.stopped || !this.record.admitted || this.waiting()) return;
    if (seq !== undefined) this.canvasSeq = seq;
    if (this.canvasParts.length >= CANVAS_INBOX_MAX) {
      this.canvasParts.shift();
      this.canvasResync = true;
    }
    this.canvasParts.push(part);
    if (!this.hearHost()) this.env.changed();
    this.env.canvasChanged?.(this);
  }
  private onCanvasCursor(plain: Uint8Array) {
    if (!this.record.admitted) return;
    let cursor: Seen;
    try {
      const value = decode(plain);
      if (!isCanvasCursorFromHost(value) || value.from === this.record.member) return;
      cursor = value;
    } catch { return; }
    this.canvasCursors.delete(cursor.from);
    if (this.canvasCursors.size >= CANVAS_INBOX_MAX) {
      const oldest = this.canvasCursors.keys().next();
      if (!oldest.done) this.canvasCursors.delete(oldest.value);
    }
    this.canvasCursors.set(cursor.from, cursor);
    if (!this.hearHost()) this.env.changed();
    this.env.canvasChanged?.(this);
  }
  takeCanvas() {
    const batch = { parts: this.canvasParts, resync: this.canvasResync, cursors: [...this.canvasCursors.values()] };
    this.canvasParts = [];
    this.canvasResync = false;
    this.canvasCursors.clear();
    return batch;
  }
  private async roomSocket() {
    const ws = this.socket;
    if (!ws || !this.connected || this.waiting() || !await this.save()) return;
    if (ws === this.socket && ws.readyState === 1 && !this.removed && this.record.admitted && !this.waiting()) return ws;
  }
  async sendCanvas(parts: unknown) {
    if (!Array.isArray(parts) || parts.length > CANVAS_INBOX_MAX || !parts.every(isCanvasPart)) {
      throw new Error('Invalid canvas parts.');
    }
    const ws = await this.roomSocket();
    if (!ws || ws !== this.socket) return;
    const key = parseKey(this.record.key)!;
    const canEdit = this.record.access === 'owner' || this.record.access === 'collaborator';
    for (const part of parts) {
      if (!canEdit && part.op !== 'list' && part.op !== 'sync1') continue;
      const body = seal(key, 'guest', 'yjs', this.record.room, canvasSealId(part), encode(part));
      ws.send(JSON.stringify({ v: 1, type: 'yjs', body }));
    }
  }
  async sendCanvasCursor(cursor: unknown) {
    if (!isCanvasCursor(cursor)) throw new Error('Invalid canvas cursor.');
    const ws = await this.roomSocket();
    if (!ws || ws !== this.socket) return;
    const body = seal(parseKey(this.record.key)!, 'guest', 'presence', this.record.room, 'cursor', encode(cursor));
    ws.send(JSON.stringify({ v: 1, type: 'presence', body }));
  }

  /** Asks the host's app for its Library, waiting for a connection that is just starting. */
  async askLibrary(ask: LibraryAsk) {
    if (this.removed || this.stopped) throw new Error(LIBRARY_OFFLINE);
    if (!this.record.admitted || this.waiting()) throw new Error('Wait for the host to let you in first.');
    await this.library.ready();
    const ws = await this.roomSocket();
    if (!ws || ws !== this.socket || !this.record.member) throw new Error(LIBRARY_OFFLINE);
    return this.library.ask(parseKey(this.record.key)!, this.record.room, this.record.member, ask,
      body => ws.send(JSON.stringify({ v: 1, type: 'presence', body })));
  }

  async listMembers(): Promise<Member[]> {
    if (!await this.save() || this.stopped) throw new RoomChangedError();
    if (this.record.access !== 'owner') throw new Error(MEMBER_OWNER_ONLY);
    const key = parseKey(this.record.key);
    if (!this.record.admitted || this.waiting() || !key) throw new Error('Wait for the host to let you in first.');
    const socket = this.socket;
    if (!this.connected || this.removed || !this.host || socket?.readyState !== WebSocket.OPEN) throw new Error(MEMBER_NO_ANSWER);
    const id = crypto.randomUUID().replace(/-/g, '');
    const replyKey = crypto.getRandomValues(new Uint8Array(32));
    const request = new TextEncoder().encode(JSON.stringify({ ask: { do: 'members' }, reply: encodeBytes(replyKey) }));
    const body = seal(key, 'guest', 'send', this.record.room, id, request);
    return new Promise((resolve, reject) => {
      const finish = (result: Member[] | Error) => {
        this.memberRequests.delete(id);
        clearTimeout(timer);
        if (result instanceof Error) reject(result); else resolve(result);
      };
      const timer = setTimeout(() => finish(new Error(MEMBER_NO_ANSWER)), MEMBER_ASK_TIMEOUT);
      this.memberRequests.set(id, { key: replyKey, finish });
      try { socket.send(JSON.stringify({ v: 1, type: 'send', body })); }
      catch { finish(new Error(MEMBER_NO_ANSWER)); }
    });
  }

  private receiveMemberReply(id: string, ack?: MemberAck) {
    const request = this.memberRequests.get(id);
    if (!request) return;
    if (this.record.access !== 'owner' || !this.record.admitted) {
      request.finish(new Error(MEMBER_OWNER_ONLY));
    } else if (ack?.status === 'refused' || ack?.status === 'failed') {
      const reason = typeof ack.error === 'string' ? ack.error : '';
      request.finish(new Error(reason.startsWith('not a message')
        ? "The host's Yoke needs an update before an Owner can do this."
        : reason || "The host's Yoke couldn't list the people in this project. Try again."));
    } else if (ack?.status === 'answered') {
      try {
        if (typeof ack.reply !== 'string') throw new Error();
        const opened = open(request.key, 'host', 'answer', this.record.room, ack.reply);
        const members = JSON.parse(new TextDecoder().decode(opened.plain))?.members;
        if (opened.id !== id || !Array.isArray(members) || !members.every(m =>
          m && typeof m.id === 'string' && typeof m.name === 'string' && typeof m.admitted === 'boolean'
          && (m.role === undefined || ['owner', 'lead', 'collaborator', 'viewer'].includes(m.role)))) throw new Error();
        request.finish(members);
      } catch { request.finish(new Error("The host's Yoke didn't send a readable member list. Try again.")); }
    }
  }

  /** The Owners' agents the host's latest snapshot lists. */
  private listedOwnerAgents(): SharedOwnerAgent[] {
    const listed = (this.record.agents as { owner_agents?: unknown } | undefined)?.owner_agents;
    return Array.isArray(listed) ? listed as SharedOwnerAgent[] : [];
  }

  /** Another person's word on their own agents, as the relay says `from` sent it: opened only
   *  once this browser is let in, and only when the host lists an approved agent of theirs. */
  private onOwnerReport(from: string, body: string) {
    const listed = this.listedOwnerAgents();
    if (!this.record.admitted || this.removed || this.waiting() || !listed.some(a => a.member === from && !a.waiting)) return;
    const now = this.env.now(), recent = (this.ownerOpened.get(from) ?? []).filter(t => now - t >= 0 && now - t < OWNER_GAP);
    if (recent.length >= OWNER_BURST) return;
    this.ownerOpened.set(from, [...recent, now]);
    try {
      const opened = open(parseKey(this.record.key)!, 'guest', 'presence', this.record.room, body);
      const agents = opened.id === OWNER_PART ? readOwnerReport(decode(opened.plain)) : null;
      if (!agents) return;
      this.ownerWords.set(from, withReport(this.ownerWords.get(from) ?? [], from, agents, now, listed));
      this.env.changed();
    } catch { /* not one this browser can read */ }
  }

  /** Forget what was said of agents that the host's list in the sealed `body` no longer has, so it
   *  isn't taken for word on another added later under the same name. */
  private forgetUnlisted(body: string) {
    if (!this.ownerWords.size) return;
    try {
      const { plain } = open(parseKey(this.record.key)!, 'host', 'agents', this.record.room, body);
      const agents = decode(plain) as { owner_agents?: unknown } | null;
      const listed = Array.isArray(agents?.owner_agents) ? agents.owner_agents as SharedOwnerAgent[] : [];
      for (const [member, words] of this.ownerWords) this.ownerWords.set(member, withReport(words, member, [], 0, listed));
    } catch { /* not readable yet: it says nothing of who is listed */ }
  }

  /** What each Owner's Yoke last said of their agents the host lists. */
  ownerHeard(): OwnerHeard[] { return heardFrom(this.ownerWords, this.listedOwnerAgents()); }

  private cancelMemberRequests() {
    for (const request of this.memberRequests.values()) request.finish(new Error(MEMBER_NO_ANSWER));
  }

  /** Whether this guest's link had no room key and the host's app hasn't handed it over yet. */
  waiting() { return !!this.record.key_ask; }
  /** Without the key only the ask for it goes. The host keeps it and wraps the key at Admit. A
   * browser reconnects after a minute's silence and the relay holds 20 asks a day, so it goes again
   * only every two hours: enough for one lost on the way, or one the relay let go after a day. */
  private async ask() {
    if (!this.waiting() || !this.socket) return;
    await this.save(record => {
      const { key_ask, key_token, room, member, key_asked } = record;
      if (!key_ask || !key_token || !member || !this.socket) return;
      // A clock set back counts as long ago. Tabs share the throttle in storage.
      const now = this.env.now(), age = key_asked === undefined ? Infinity : now - key_asked;
      if (age >= 0 && age < ASK_EVERY) return;
      const body = askBody(key_ask, key_token, room, member);
      if (!body) return;
      this.socket.send(JSON.stringify({ v: 1, type: 'send', body }));
      record.key_asked = now;
    });
  }
  /** The room key, wrapped to this guest's one-time key. Another guest's, or one after the key came, is passed over. */
  private async onKey(body: string, seq?: number) {
    const wasWaiting = this.waiting();
    if (!await this.save(record => {
      const { key_ask, key_token, room, member } = record;
      if (!key_ask || !key_token || !member) {
        if (!wasWaiting && !key_ask && typeof seq === 'number' && seq > (record.last_seq ?? 0)) record.last_seq = seq;
        return;
      }
      const key = unwrap(key_ask, key_token, body, room, member);
      if (!key) return;
      record.key = key; delete record.key_ask; delete record.key_token; delete record.key_asked;
    }) || !wasWaiting || this.waiting()) return;
    await this.env.persist();
    // Frames already queued on this socket are dropped, so `last_seq` stays where the wait began.
    const old = this.socket; this.socket = null; this.connected = false;
    // A socket already gone has its own reconnect coming, which starts from the same place.
    if (old) { this.rejoin = true; old.close(); }
    this.env.changed();
  }
  /** Tells the host's app that this one can read private channels, at most every six hours. Tabs
   * share the throttle in storage. */
  private async sayReads() {
    const due = (record: RoomRecord) => this.readsLost || readsDue(record, this.env.now());
    if (!this.connected || !this.dmRelay || !this.host || !this.record.admitted || this.waiting() || !due(this.record)) return;
    await this.save(record => {
      if (!this.socket || !this.host || !record.member || !record.admitted || !due(record)) return;
      this.socket.send(JSON.stringify(readsFrame(record, this.host)));
      record.reads_said = this.env.now();
      this.readsLost = false;
    });
  }
  async send(text: string, context?: unknown, cook?: string, channel?: string) {
    if (!text.trim()) throw new Error('Say something first.');
    if (this.removed) throw new Error('The host removed you from this project.');
    const pending: Pending = { id: crypto.randomUUID().replace(/-/g, ''), text, at: this.env.now(), ...(context ? { context } : {}), ...(cook ? { cook } : {}), ...(channel && channel !== GENERAL ? { channel } : {}) };
    const bytes = encodeSend(pending).length;
    if (pending.id.length + 4 + Math.ceil((bytes + 40) * 4 / 3) > 256 * 1024) throw new Error("That's too long to send in one message.");
    let refusal: string | undefined;
    if (!await this.save(record => {
      if (record.key_ask) refusal = 'Wait for the host to let you in first.';
      else if (record.access === 'viewer') refusal = 'Viewers can read this project but cannot send messages.';
      else if (!record.admitted && (record.outbox?.length ?? 0) >= 20) refusal = 'Wait for the host to let you in before sending more.';
      else if ((refusal = channelRefusal(record, channel, cook))) return;
      else (record.outbox ??= []).push(pending);
    })) throw new RoomChangedError();
    if (refusal) throw new Error(refusal);
    await this.flush(); this.env.changed(); return pending.id;
  }
  async dismiss(id: string) {
    if (await this.save(record => {
      if (record.outbox) record.outbox = record.outbox.filter(p => p.id !== id || !['refused', 'failed'].includes(p.ack?.status ?? ''));
    })) this.env.changed();
  }
  async flush() {
    if (!this.connected || !await this.save() || this.waiting() || this.record.access === 'viewer') return;
    for (const p of this.record.outbox ?? []) {
      if (p.ack || this.sent.has(p.id)) continue;
      const body = seal(parseKey(this.record.key)!, 'guest', 'send', this.record.room, p.id, encodeSend(p));
      this.socket?.send(JSON.stringify({ v: 1, type: 'send', body })); this.sent.add(p.id);
    }
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.timer); clearInterval(this.heartbeat);
    this.cancelMemberRequests();
    this.library.stop();
    this.socket?.close(); this.socket = null; this.connected = false;
    this.takeCanvas();
  }
  /** The host's own name and photo, sent with their agents; null from a Yoke that doesn't (`shared_host` in guest.rs). */
  sharedHost() { const h = (this.record.agents as any)?.host; return typeof h?.name === 'string' && h.name.trim() ? { name: h.name as string, photo: h.photo as string | null } : null; }
  view() { const { key_ask: _secret, key_token: _token, key_asked: _asked, join_id: _join, fallback: _fallback, channel_keys: _keys, sealed: _sealed, shared: _shared, reads_said: _said, registry, ...record } = this.record; return { ...record, ...(record.admitted && !this.waiting() && !this.removed && !this.deleted && !this.left_org && registry ? { registry } : {}), admitted: !!record.admitted && !this.waiting(), host: this.sharedHost(), channels: channelsView(this.record), connected: this.connected, host_online: this.connected && this.env.now() - this.hostSeen < 45000, removed: this.removed, deleted: this.deleted, left_org: this.left_org, problem: this.problem, outbox: this.record.outbox ?? [], omitted_beads: (this.record.beads as any)?.omitted ?? 0, omitted_open_beads: (this.record.beads as any)?.omitted_open ?? (this.record.beads as any)?.omitted ?? 0 }; }
}
