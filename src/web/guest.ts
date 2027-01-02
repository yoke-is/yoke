import { encode as encodeBytes, parseKey, validId, seal, open } from './seal';
import { parseInvitePath } from '../invitePath';
import { BrowserStore, RoomChangedError, dropNewer, hasTaken, newerInvite, takeFallback, takeNewer, type Invite, type RoomRecord, type Pending } from './store';
import { askBody, isKeywrap, unwrap } from './keywrap';
import { HOST_UPDATE, isLibrary, LibraryAsks, LIBRARY_OFFLINE, NO_ANSWER, NOT_AN_ASK, OTHER_REPLY, type LibraryAsk } from './library';
import { channelRefusal, channelsView, noteJoined, readsDue, readsFrame, takeHandout, takePrivate } from './channels';
import { GENERAL } from '../channelsLogic';
import { NO_NAME } from '../peopleMentionLogic';
import type { CheckInAsk } from './library';
import type { Member } from '../room';
import type { Part } from '../canvas/canvasSync';
import type { Seen } from '../canvas/presence';
import { isCanvasCursor, isCanvasCursorFromHost, isCanvasPart } from '../canvas/wire';
import { LONGEST_TO, toPeople } from './channels';

const HOST_ASK_TIMEOUT = 20_000;
const HOST_NO_ANSWER = "The owner's Yoke didn't answer. It has to be open and online for this; try again.";
const CHANNELS_TOO_OLD = "The owner's Yoke needs an update before you can join or leave a channel.";
const MEMBER_OWNER_ONLY = "Only an Admin can see who's here.";
type AskAck = { status?: unknown; reply?: unknown; error?: unknown };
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

function encodeSend({ text, context, cook, agent, channel, to }: Pending) {
  return new TextEncoder().encode(JSON.stringify({ text, context: context || undefined, cook, agent, channel, to: to || undefined }));
}

export function parseLink(link: string, defaultRelay: string, trusted: string[], strictRelay = false) {
  const bad = () => new Error("That isn't a Yoke invite link. Paste the whole link the owner sent.");
  const [head, fragment] = link.trim().split('#');
  if (!fragment) throw bad();
  let relay: string, path: string;
  if (head.startsWith('yoke://')) { relay = defaultRelay.replace(/\/$/, ''); path = head.slice(7); }
  else {
    const m = /^(https?):\/\/([^/]+)\/(.*)$/.exec(head);
    if (!m || m[2].includes('@')) throw bad();
    const host = m[2].split(':')[0], octets = host.split('.').map(Number);
    const privateHost = host === 'localhost' || (octets.length === 4 && octets.every(n => Number.isInteger(n) && n >= 0 && n < 256) && (octets[0] === 127 || octets[0] === 10 || (octets[0] === 192 && octets[1] === 168) || (octets[0] === 172 && octets[1] >= 16 && octets[1] < 32) || (octets[0] === 100 && octets[1] >= 64 && octets[1] < 128)));
    if (m[1] === 'http' && !privateHost) throw new Error("This invite link isn't secure (http). Ask the owner for an https link.");
    relay = `${m[1]}://${m[2]}`; path = m[3];
  }
  const field = (key: string) => fragment.split('&').find(v => v.startsWith(`${key}=`))?.slice(key.length + 1) ?? '';
  // r= is a role hint; only relay= names the original transport.
  const named = fragment.split('&').filter(v => v.startsWith('relay=')).map(v => v.slice(6)).find(Boolean)?.replace(/\/$/, '').toLowerCase();
  if (named && (strictRelay || trusted.includes(named))) relay = named;
  if (!trusted.includes(relay)) throw new Error('This invite names an untrusted server. Ask the owner for a new link.');
  const invite = parseInvitePath('/' + path.replace(/\/+$/, ''));
  if (!invite) throw bad();
  const room = invite.room.toLowerCase();
  const key = field('k'), secret = field('i'), token = field('w');
  // A single-use invite carries a one-time token in place of the room key: the guest asks the
  // host's app for the key with it, and gets it at the host's Admit.
  const keyless = !key && !!parseKey(token);
  if (!(keyless || parseKey(key)) || !validId(secret)) throw new Error("This invite link is damaged: its key doesn't read. Ask the owner to copy it again.");
  let projectName = invite.project ?? '';
  try { projectName = decodeURIComponent(field('n')) || projectName; }
  catch { /* Use the project from the path if the legacy name is damaged. */ }
  projectName = projectName.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 120);
  return { room, relay, key, secret, ...(keyless ? { key_token: token } : {}), ...(projectName ? { projectName } : {}) };
}
/** The host's frames kept in the stored room. */
const STORED = ['event', 'beads', 'agents', 'ack', 'registry', 'dm', 'channel'];
/** The most characters of frames saved in one write: opening them holds the page, and other tabs' writes, meanwhile. */
const TOGETHER_CHARS = 4 << 20;
/** Whether a frame only changes the stored room. A wrapped room key also starts the connection again. */
const isStored = (f: Record<string, any> | null) => STORED.includes(f?.type) && !isKeywrap(String(f!.body));
const ASK_EVERY = 2 * 60 * 60 * 1000;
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
const LATER = "Yoke couldn't join this project just now. Try again.";
const GONE = "This project can't be opened any more. Ask the owner for a new link.";
export class GuestRoom {
  socket: WebSocket | null = null; connected = false; host: string | null = null; hostSeen = 0;
  removed = false; deleted = false; left_org = false; problem: string | null = null;
  /** A join still waiting to finish: whether its last try failed, and the reason once it is refused for good. */
  joinFailed = false;
  refused: string | null = null;
  private stopped = false; private backoff = 1000; private timer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>; private heard = 0; private sent = new Set<string>();
  private frames = Promise.resolve(); private inbox: { ws: WebSocket; data: string }[] = []; private rejoin = false; private recovered = false;
  private redeeming = false;
  /** What this person asked the host's app and it hasn't answered. */
  private asks = new Map<string, { owner: boolean; answered: (ack?: AskAck) => void; fail: (why: Error) => void }>();
  private library = new LibraryAsks();
  private dmRelay = false; private readsLost = false;
  private canvasParts: Part[] = [];
  private canvasCursors = new Map<string, Seen>();
  private canvasResync = false;
  // The chat checkpoint is shared across tabs, but each tab has its own Yjs documents.
  private canvasSeq = 0;
  constructor(readonly store: BrowserStore, readonly sub: string, public record: RoomRecord, readonly env: GuestEnv) {}
  private stoppedWriting(error: unknown) {
    const { room, join_id } = this.record;
    this.stop();
    if (!(error instanceof RoomChangedError)) { this.env.stale(); throw error; }
    this.env.forgotten?.(room, join_id);
  }
  private async save(mutate?: (room: RoomRecord) => void) {
    let badFrame = false;
    const waited = this.waiting();
    try {
      this.record = await this.store.updateRoom(this.sub, this.record, mutate && (record => {
        try { mutate(record); } catch (e) { badFrame = true; throw e; }
      }));
      if (waited && !this.waiting()) this.startOver();
      return true;
    } catch (e) { if (badFrame) throw e; this.stoppedWriting(e); return false; }
  }
  /** The room key came, here or in another tab: connects again from where the wait for it began. */
  private startOver() {
    this.problem = null;
    // Frames already queued on this socket are dropped, so `last_seq` stays where it is.
    const old = this.socket; this.socket = null; this.connected = false;
    // A socket already gone has its own reconnect coming, which starts from the same place.
    if (old) { this.rejoin = true; old.close(); }
  }
  /** Ends a waiting join for good, unless it has moved on by now. */
  private async refuse(pending: RoomRecord, why: string, gone = false) {
    // Whoever finds the join gone says why, so the reason comes first.
    this.refused = why;
    if (!await this.store.removePending(this.sub, pending, gone).catch(() => false)) this.refused = null;
  }
  /** Whether the relay has this person in the room, which it says with a hello; null when it can't be asked.
   *  It takes someone in and spends their invite in one step, so after "already used" the answer is final. */
  private askIfIn(token: string): Promise<boolean | null> {
    return new Promise(resolve => {
      let ws: WebSocket;
      try { ws = this.env.socket(this.socketUrl()); } catch { return resolve(null); }
      const answer = (isIn: boolean | null) => {
        clearTimeout(late);
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        ws.close(); resolve(isIn);
      };
      const late = setTimeout(() => answer(null), 10_000);
      ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token, since: this.record.last_seq ?? 0 }));
      ws.onmessage = e => { try { if (JSON.parse(String(e.data))?.type === 'hello') answer(true); } catch { /* not the answer */ } };
      ws.onclose = e => answer(e.code === 4003 || e.code === 4005 || (e.code === 4001 && e.reason === 'unauthorized') ? false : null);
      ws.onerror = () => answer(null);
    });
  }
  private socketUrl() { return `${this.record.relay.replace(/^http/, 'ws')}/api/rooms/${this.record.room}/ws`; }
  /** Joins with the saved invite. The join still waits for its hello when another try had used it. */
  async redeem() {
    const token = await this.env.token();
    // Redeeming means the relay holds no membership from the saved invite, so a newer one goes instead.
    if (!await this.save(record => { takeFallback(record); if (record.secret || newerInvite(record)) record.tries = (record.tries ?? 0) + 1; })) throw new RoomChangedError();
    const newer = newerInvite(this.record), pending = { ...this.record, ...newer };
    if (!pending.secret) return;
    const r = await this.env.fetch(`${pending.relay}/api/rooms/${pending.room}/redeem`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ invite: pending.secret, name: pending.name }) })
      .catch(() => { throw new Error(LATER); });
    if (!r.ok) {
      const code = await r.json().then(v => v?.error).catch(() => '');
      const message = code === 'no_room' ? GONE : code === 'removed' ? "The owner removed you, and this link can't let you back in. Ask them for a new one." : code === 'not_member' ? "This link can't let your Yoke account in. Ask the owner for a new link." : r.status === 410 ? 'This invite has expired. Ask the owner for a new link.' : r.status === 403 ? "This invite was already used, or isn't valid. Ask the owner for a new link." : LATER;
      if (newer) return this.newerRefused(newer, r.status === 403 || r.status === 410 || code === 'no_room', code === 'invite_used_or_unknown', message);
      if (code === 'invite_used_or_unknown') {
        // Another tab, or an earlier try whose answer never came, may be what used it. With no other
        // try, someone who is in joined from another app, and a link without the project's key gives
        // the key to that app alone.
        this.refused = message;
        if (!await this.save()) throw new Error(message);
        this.refused = null;
        if (this.record.member) return;
        if ((this.record.tries ?? 0) > 1 || !this.record.key_ask) {
          const isIn = await this.askIfIn(token);
          if (isIn) return;
          if (isIn === null) throw new Error(LATER);
        }
      }
      if (r.status === 403 || r.status === 410 || code === 'no_room') await this.refuse(pending, message, code === 'no_room');
      throw new Error(message);
    }
    const reply = await r.json();
    if (typeof reply.member !== 'string' || typeof reply.name !== 'string') throw new Error(LATER);
    const membership = typeof reply.membership === 'string' ? reply.membership : undefined;
    if (newer) return this.askAnew(record => { takeNewer(record, newer); Object.assign(record, { access: reply.role, admitted: !!reply.admitted, membership }); });
    try {
      this.record = await this.store.commitJoin(this.sub, pending, { access: reply.role, admitted: !!reply.admitted, member: reply.member, name: reply.name, membership });
    } catch (e) { this.stoppedWriting(e); throw e; }
    await this.env.persist();
  }
  /** The relay turned down the newer invite. One refused for good goes, and the ask from before it stays. */
  private async newerRefused(newer: Invite, final: boolean, used: boolean, message: string) {
    let taken = false;
    await this.askAnew(record => {
      // Used by another tab, or by an earlier try whose answer never came, and the new membership with it:
      // a Leave that named the old one would be refused.
      if (used && record.fallback?.secret === newer.secret && (record.tries ?? 0) > 1) { takeNewer(record, newer); delete record.membership; }
      taken = hasTaken(record, newer);
      if (final || taken) dropNewer(record, newer);
    });
    if (!taken) throw new Error(message);
  }
  private async askAnew(mutate: (record: RoomRecord) => void) {
    if (!await this.save(mutate)) throw new RoomChangedError();
    if (this.connected) await this.ask();
    this.env.changed();
  }
  /** Redeems the newer invite of someone who waits for the room key. Gives why it was refused for good;
   *  throws while it may still work, and then it is tried again with the next ask for the key. */
  async redeemNewer(): Promise<string | null> {
    this.redeeming = true;
    try { await this.redeem(); this.problem = null; return null; }
    catch (e) { if (this.record.fallback) throw e; return (e as Error).message; }
    finally { this.redeeming = false; }
  }
  async connect(refresh = false) {
    if (this.stopped) return;
    try {
      if (!await this.save()) return;
      const token = await this.env.token(refresh);
      if (this.stopped || !await this.save() || this.stopped) return;
      const ws = this.env.socket(this.socketUrl());
      this.socket = ws; this.heard = this.env.now(); this.sent.clear();
      ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token, since: this.record.last_seq ?? 0 }));
      // A frame left over from a socket given up for the key's rejoin waits for the relay's replay.
      ws.onmessage = e => {
        if (ws === this.socket) this.heard = this.env.now();
        this.inbox.push({ ws, data: String(e.data) });
        this.frames = this.frames.then(() => this.drain()).catch(() => { if (!this.stopped) { this.problem = 'Messages could not be opened. Ask the owner for a new link.'; this.env.changed(); } });
      };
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
    } catch {
      if (this.record.secret) { this.joinFailed = true; this.env.changed(); }
      this.retry(refresh);
    }
  }
  private retry(refresh = false) {
    if (this.stopped || this.removed) return;
    this.timer = setTimeout(() => void this.connect(refresh), this.backoff); this.backoff = Math.min(30000, this.backoff * 2);
  }
  async closed(code: number, reason = '') {
    this.cancelAsks();
    this.library.disconnected();
    if (Math.abs(this.env.now() - (this.record.reads_said ?? -Infinity)) < READS_SURE) this.readsLost = true;
    this.env.changed();
    if (this.stopped) return;
    // The key came: connect again at once, so the relay replays what came while waiting for it.
    if (this.rejoin) { this.rejoin = false; void this.connect(); return; }
    if ((code === 4003 || (code === 4001 && reason === 'unauthorized')) && this.record.secret) {
      try { await this.redeem(); this.retry(); } catch {
        this.joinFailed = true; this.env.changed();
        if (!this.refused) this.retry();
      }
      return;
    }
    if (this.record.secret && code === 4005) {
      await this.refuse(this.record, GONE, true);
      this.env.changed();
      if (!this.refused) this.retry();
      return;
    }
    if (code === 4005 || code === 4004 || code === 4003 || (code === 4001 && reason === 'unauthorized')) {
      this.library.stop(); this.removed = true; this.deleted = code === 4005; this.left_org = code === 4004; this.env.changed(); return;
    }
    if (this.record.secret && code !== 4002) { this.joinFailed = true; this.env.changed(); }
    this.retry(code === 4002 || code === 4013);
  }
  /** Takes what has arrived, in order. Frames that only change the stored room go together: a new
   * member's backlog is hundreds of messages with the channels and agents last, and saving and
   * drawing each by itself keeps those off the screen for minutes. Canvas parts among them follow
   * in their own order: they have their own place in the backlog (`canvasSeq`), and each hello asks
   * for the whole canvas again. */
  private async drain() {
    const stored: Record<string, any>[] = [], canvas: Record<string, any>[] = [];
    let size = 0;
    while (this.inbox.length) {
      const { ws, data } = this.inbox[0];
      if (ws !== this.socket) { this.inbox.shift(); continue; }
      let f;
      try { f = JSON.parse(data); } catch (e) { if (stored.length || canvas.length) break; this.inbox.shift(); throw e; }
      if (f?.type === 'yjs') { this.inbox.shift(); canvas.push(f); continue; }
      if (!isStored(f)) {
        if (stored.length || canvas.length) break;
        this.inbox.shift();
        return this.onFrame(f);
      }
      if (stored.length && size + data.length > TOGETHER_CHARS) break;
      this.inbox.shift(); stored.push(f); size += data.length;
    }
    const ws = this.socket;
    try { if (stored.length) await this.onStored(stored); }
    finally { for (const f of canvas) if (ws === this.socket) await this.onFrame(f); }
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
        delete record.secret;
        // Which app used the first invite isn't known, so a newer one still goes while the key is missing.
        if (!record.key_ask) delete record.fallback;
        if (finishedJoin || !record.fallback) delete record.tries;
      })) return;
      if (!this.record.admitted) this.cancelAsks();
      else if (this.record.access !== 'owner') this.cancelAsks(true);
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
    if (!this.host || f.from !== this.host) return;
    if (f.type === 'yjs') { await this.onCanvasPart(f.body, f.seq); return; }
    if (isStored(f) || (STORED.includes(f.type) && this.isOld(f))) return this.onStored([f]);
    if (STORED.includes(f.type)) { await this.onKey(String(f.body), f.seq); return; }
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
  }
  private isOld(f: Record<string, any>) { return f.seq !== undefined && f.seq <= (this.record.last_seq ?? 0); }
  /** Saves these frames of the host's in one write and draws once. */
  private async onStored(all: Record<string, any>[]) {
    if (this.stopped || !this.host) return;
    const frames = all.filter(f => f.from === this.host);
    if (!frames.length) return;
    const fresh = frames.filter(f => !this.isOld(f));
    if (!fresh.length) {
      for (const f of frames) this.takeAnswer(f);
      // An ack this tab already has, from storage, can still be the last one a recovery waited for.
      if (frames.some(f => f.type === 'ack') && this.recovered && await this.save()) this.settle();
      // Another tab stored them, and a read of the store since brought them here.
      this.env.changed();
      return;
    }
    let heard = false, unread: { error: unknown } | null = null;
    // Merge the frames with the stored row so another tab's queued text is never replaced.
    const waited = this.waiting();
    const saved = await this.save(record => {
      // Another tab has the key now: the relay sends these again, after what this one passed over.
      if (waited && !record.key_ask) return;
      let kept = false;
      for (const f of fresh) {
        // One that doesn't open leaves the others to be kept.
        try {
          if (!this.keep(record, f)) continue;
          if (f.type !== 'registry') kept = true;
          if (f.type !== 'registry' && f.type !== 'dm') heard = true;
        } catch (error) { unread ??= { error }; }
      }
      if (!kept || !record.outbox) return;
      const shown = new Set(Object.values(record.events ?? {}).map(e => (e as { id?: string }).id));
      record.outbox = record.outbox.filter(p => p.ack?.status !== 'sent' || !shown.has(p.ack.message));
    });
    if (!saved) return;
    // Another tab may have stored this ack already.
    for (const f of frames) this.takeAnswer(f);
    if (frames.some(f => f.type === 'ack')) this.settle();
    if (heard) this.hearHost();
    // Drawn even when another tab stored them first: the save brought them here.
    this.env.changed();
    if (unread) throw (unread as { error: unknown }).error;
  }
  /** Puts one frame into the stored room; false when it is held back or already there. */
  private keep(record: RoomRecord, f: Record<string, any>) {
    // Not readable yet. The relay replays from last_seq after the key comes.
    if (record.key_ask || (f.seq !== undefined && f.seq <= (record.last_seq ?? 0))) return false;
    if (f.type === 'dm') {
      if (!record.admitted || !takeHandout(record, this.host!, String(f.body))) return false;
    } else if (f.type === 'channel') takePrivate(record, String(f.body));
    else {
      const opened = open(parseKey(record.key)!, 'host', f.type, record.room, f.body);
      const body = JSON.parse(new TextDecoder().decode(opened.plain));
      if (f.type === 'registry') {
        // Replay on every admission, independently of the chat cursor and host heartbeat.
        if (!record.admitted || this.removed) return false;
        record.registry = body;
        return true;
      }
      if (f.type === 'event' && (!body || typeof body !== 'object')) throw new Error('Not an event.');
      if (f.type === 'event' && /^e\d+$/.test(opened.id)) (record.events ??= {})[opened.id] ??= body;
      if (f.type === 'beads') record.beads = body;
      if (f.type === 'agents') record.agents = body;
      if (f.type === 'ack' && body.id === opened.id) {
        const pending = record.outbox?.find(p => p.id === body.id);
        if (pending) pending.ack = body.ack;
      }
    }
    if (typeof f.seq === 'number') record.last_seq = f.seq;
    return true;
  }
  /** Gives an ack to the ask of this tab's it answers. Only this tab knows of the ask, so it counts
   * even when another tab stored the frame first. */
  private takeAnswer(f: Record<string, any>) {
    if (f.type !== 'ack' || !this.asks.size) return;
    const key = parseKey(this.record.key);
    if (!key) return;
    let id: string, ack: AskAck;
    try {
      const opened = open(key, 'host', 'ack', this.record.room, String(f.body));
      const body = JSON.parse(new TextDecoder().decode(opened.plain));
      if (body.id !== opened.id) return;
      id = opened.id; ack = body.ack;
    } catch { return; }
    this.asks.get(id)?.answered(ack);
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
  async askLibrary(ask: LibraryAsk | CheckInAsk) {
    if (this.removed || this.stopped) throw new Error(LIBRARY_OFFLINE);
    if (!this.record.admitted || this.waiting()) throw new Error('Wait for the owner to let you in first.');
    await this.library.ready();
    const ws = await this.roomSocket();
    if (!ws || ws !== this.socket || !this.record.member) throw new Error(LIBRARY_OFFLINE);
    return this.library.ask(parseKey(this.record.key)!, this.record.room, this.record.member, ask,
      body => ws.send(JSON.stringify({ v: 1, type: 'presence', body })));
  }

  async listMembers(): Promise<Member[]> {
    return this.askHost({ do: 'members' }, answer => {
      const members = answer?.members;
      return Array.isArray(members) && members.every(m =>
        m && typeof m.id === 'string' && typeof m.name === 'string' && typeof m.admitted === 'boolean'
        && (m.role === undefined || ['owner', 'lead', 'collaborator', 'viewer'].includes(m.role))) ? members as Member[] : undefined;
    }, { owner: true, tooOld: "The owner's Yoke needs an update before an Admin can do this.",
      failed: "The owner's Yoke couldn't list the people in this project. Try again.",
      unreadable: "The owner's Yoke didn't send a readable member list. Try again." });
  }

  /** Joins public channel `channel`, or leaves it, which undoes it (`set_joined` in guest.rs). */
  async setJoined(channel: string, join: boolean) {
    const joined = this.record.access === 'viewer' ? await this.viewerJoined(channel, join) : await this.askHost({ do: join ? 'join_channel' : 'leave_channel', channel },
      answer => answer?.channel?.channel === channel && typeof answer.channel.joined === 'boolean' ? answer.channel.joined as boolean : undefined,
      { tooOld: CHANNELS_TOO_OLD,
        failed: "The owner's Yoke couldn't change who is in that channel. Try again.",
        unreadable: "The owner's Yoke answered with something else; try again." });
    if (await this.save(record => noteJoined(record, channel, joined))) this.env.changed();
  }

  /** A Viewer's join or leave, which goes the way a Library ask does: the relay carries no `send` of
   *  theirs. The Library's own words for a failure would talk of the Library. */
  private async viewerJoined(channel: string, join: boolean): Promise<boolean> {
    const reply = await this.askLibrary({ op: 'channel', channel, join }).catch((e: Error) => {
      if (e.message === HOST_UPDATE || NOT_AN_ASK.test(e.message)) throw new Error(CHANNELS_TOO_OLD);
      if (e.message === LIBRARY_OFFLINE || e.message === NO_ANSWER) throw new Error(HOST_NO_ANSWER);
      throw e;
    });
    const { op, channel: done, joined } = reply.header;
    if (op !== 'channel' || done !== channel || typeof joined !== 'boolean') throw new Error(OTHER_REPLY);
    return joined;
  }

  /** Asks the host's app to do `ask` for this person and gives what `read` makes of its answer,
   *  sealed with a key only the two hold. `owner`: the host does it only for an Owner. */
  private async askHost<T>(ask: object, read: (answer: any) => T | undefined, { owner = false, tooOld, failed, unreadable }: { owner?: boolean; tooOld: string; failed: string; unreadable: string }): Promise<T> {
    if (!await this.save() || this.stopped) throw new RoomChangedError();
    if (owner && this.record.access !== 'owner') throw new Error(MEMBER_OWNER_ONLY);
    const key = parseKey(this.record.key);
    if (!this.record.admitted || this.waiting() || !key) throw new Error('Wait for the owner to let you in first.');
    const socket = this.socket;
    if (!this.connected || this.removed || !this.host || socket?.readyState !== WebSocket.OPEN) throw new Error(HOST_NO_ANSWER);
    const id = crypto.randomUUID().replace(/-/g, '');
    const replyKey = crypto.getRandomValues(new Uint8Array(32));
    const request = new TextEncoder().encode(JSON.stringify({ ask, reply: encodeBytes(replyKey) }));
    const body = seal(key, 'guest', 'send', this.record.room, id, request);
    return new Promise((resolve, reject) => {
      const end = () => { this.asks.delete(id); clearTimeout(timer); };
      const fail = (why: Error) => { end(); reject(why); };
      const answered = (ack?: AskAck) => {
        if (!this.record.admitted || (owner && this.record.access !== 'owner')) return fail(new Error(owner ? MEMBER_OWNER_ONLY : HOST_NO_ANSWER));
        if (ack?.status === 'refused' || ack?.status === 'failed') {
          const reason = typeof ack.error === 'string' ? ack.error : '';
          return fail(new Error(reason.startsWith('not a message')
            ? tooOld
            : reason || failed));
        }
        if (ack?.status !== 'answered') return;
        let result: T | undefined;
        try {
          if (typeof ack.reply !== 'string') throw new Error();
          const opened = open(replyKey, 'host', 'answer', this.record.room, ack.reply);
          if (opened.id === id) result = read(JSON.parse(new TextDecoder().decode(opened.plain)));
        } catch { /* said below */ }
        if (result === undefined) return fail(new Error(unreadable));
        end();
        resolve(result);
      };
      const timer = setTimeout(() => fail(new Error(HOST_NO_ANSWER)), HOST_ASK_TIMEOUT);
      this.asks.set(id, { owner, answered, fail });
      try { socket.send(JSON.stringify({ v: 1, type: 'send', body })); }
      catch { fail(new Error(HOST_NO_ANSWER)); }
    });
  }

  /** Ends the asks still waiting, or only those an Owner's role is needed for. */
  private cancelAsks(owners = false) {
    for (const ask of [...this.asks.values()]) if (!owners || ask.owner) ask.fail(new Error(HOST_NO_ANSWER));
  }

  /** Whether this guest's link had no room key and the host's app hasn't handed it over yet. */
  waiting() { return !!this.record.key_ask; }
  /** Without the key only the ask for it goes. The host keeps it and wraps the key at Admit. A
   * browser reconnects after a minute's silence and the relay holds 20 asks a day, so it goes again
   * only every two hours: enough for one lost on the way, or one the relay let go after a day. */
  private async ask() {
    if (!this.waiting() || !this.socket) return;
    if (newerInvite(this.record) && !this.redeeming) {
      void this.redeemNewer().then(why => { if (why) { this.problem = why; this.env.changed(); } }).catch(() => {});
    }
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
  /** `agent`: an Owner's own agent it goes to, in place of the project's. */
  async send(text: string, context?: unknown, cook?: string, channel?: string, agent?: Pending['agent']) {
    if (!text.trim()) throw new Error('Say something first.');
    if (this.removed) throw new Error('The owner removed you from this project.');
    const pending: Pending = { id: crypto.randomUUID().replace(/-/g, ''), text, at: this.env.now(), ...(context ? { context } : {}), ...(cook ? { cook } : {}), ...(agent ? { agent } : {}), ...(channel && channel !== GENERAL ? { channel } : {}) };
    const bytes = encodeSend(pending.channel ? { ...pending, to: LONGEST_TO } : pending).length;
    if (pending.id.length + 4 + Math.ceil((bytes + 40) * 4 / 3) > 256 * 1024) throw new Error("That's too long to send in one message.");
    let refusal: string | undefined;
    if (!await this.save(record => {
      if (record.key_ask) refusal = 'Wait for the owner to let you in first.';
      else if (record.access === 'viewer') refusal = 'Viewers can read this project but cannot send messages.';
      else if (!record.admitted && (record.outbox?.length ?? 0) >= 20) refusal = 'Wait for the owner to let you in before sending more.';
      else if ((refusal = channelRefusal(record, channel, cook))) return;
      else {
        (record.outbox ??= []).push(pending.channel ? { ...pending, to: toPeople(record, channel, true) ?? '' } : pending);
      }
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
    // An app that didn't note it may have left some in the outbox, from any time their channel was private.
    const unnoted = (record: RoomRecord) => (record.outbox ?? []).filter(p => !p.ack && p.to === undefined && toPeople(record, p.channel));
    if (unnoted(this.record).length) await this.save(record => { for (const p of unnoted(record)) p.to = toPeople(record, p.channel); });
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
    this.cancelAsks();
    this.library.stop();
    this.socket?.close(); this.socket = null; this.connected = false;
    this.takeCanvas();
  }
  /** The host's own name and photo, sent with their agents; null from a Yoke that doesn't (`shared_host` in guest.rs). */
  sharedHost() { const h = (this.record.agents as any)?.host; return typeof h?.name === 'string' && h.name.trim() ? { name: h.name as string, photo: h.photo as string | null } : null; }
  /** Who else is in the project by name, sent with the tasks, which come even while its agents can't be read; none from
   *  a Yoke that doesn't. The host is there under their Mac's name, left out once `sharedHost` names them. `choices` has
   *  each member's id, so this person is left out under a new name too; an older Yoke sends the names alone. */
  private sharedPeople(): string[] {
    const sent = (this.record.beads as any)?.accountable;
    const listed: unknown = sent?.choices ?? sent?.people;
    if (!Array.isArray(listed)) return [];
    const hostNamed = !!this.sharedHost();
    return listed
      .filter((c: any) => (typeof c === 'string' ? !(hostNamed && c === sent.host) : c?.id !== this.record.member))
      .map((c: any) => (typeof c === 'string' ? c : c?.name))
      .filter((n: unknown): n is string => typeof n === 'string' && !!n.trim());
  }
  /** This person's name as the project's people see it now; the one they joined with until the tasks bring it. */
  private ownName(): string {
    const choices: unknown = (this.record.beads as any)?.accountable?.choices;
    const now = Array.isArray(choices) ? choices.find((c: any) => c?.id && c.id === this.record.member)?.name : null;
    return typeof now === 'string' && now.trim() && now !== NO_NAME ? now : this.record.name;
  }
  private joinTrouble() {
    if (!this.record.secret || this.refused) return this.refused;
    if (this.left_org) return "Your Yoke account can't open this project now. Ask the owner.";
    return this.joinFailed ? "Yoke couldn't join this project yet. Trying again…" : null;
  }
  view() { const { key_ask: _secret, key_token: _token, key_asked: _asked, join_id: _join, fallback: _fallback, channel_keys: _keys, sealed: _sealed, shared: _shared, reads_said: _said, registry, ...record } = this.record; return { ...record, name: this.ownName(), ...(record.admitted && !this.waiting() && !this.removed && !this.deleted && !this.left_org && registry ? { registry } : {}), admitted: !!record.admitted && !this.waiting(), host: this.sharedHost(), people: this.sharedPeople(), channels: channelsView(this.record), connected: this.connected, host_online: this.connected && this.env.now() - this.hostSeen < 45000, removed: this.removed, deleted: this.deleted, left_org: this.left_org, problem: this.problem ?? this.joinTrouble(), outbox: this.record.outbox ?? [], omitted_beads: (this.record.beads as any)?.omitted ?? 0, omitted_open_beads: (this.record.beads as any)?.omitted_open ?? (this.record.beads as any)?.omitted ?? 0 }; }
}
