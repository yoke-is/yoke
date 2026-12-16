import { parseKey, validId, seal, open } from './seal';
import { BrowserStore, type RoomRecord, type Pending } from './store';
import { askBody, isKeywrap, unwrap } from './keywrap';

function encodeSend({ text, context, cook }: Pending) {
  return new TextEncoder().encode(JSON.stringify({ text, context: context || undefined, cook }));
}

export function parseLink(link: string, defaultRelay: string, trusted: string[]) {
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
  if (named && trusted.includes(named)) relay = named;
  if (!trusted.includes(relay)) throw new Error('This invite names an untrusted relay. Ask the host for a new link.');
  const room = /^join\/([a-fA-F0-9]{32})\/*$/.exec(path)?.[1].toLowerCase();
  if (!room) throw bad();
  const key = field('k'), secret = field('i'), token = field('w');
  // A single-use invite carries a one-time token in place of the room key: the guest asks the
  // host's app for the key with it, and gets it at the host's Admit.
  const keyless = !key && !!parseKey(token);
  if (!(keyless || parseKey(key)) || !validId(secret)) throw new Error("This invite link is damaged: its key doesn't read. Ask the host to copy it again.");
  return keyless ? { room, relay, key: '', secret, key_token: token } : { room, relay, key, secret };
}
const ASK_EVERY = 2 * 60 * 60 * 1000;
export function takeFragment(location: Pick<Location, 'href' | 'hash'>, history: Pick<History, 'replaceState'>) {
  if (!location.hash) return null;
  const link = location.href; history.replaceState(null, '', link.split('#')[0]); return link;
}
export interface GuestEnv {
  fetch: typeof fetch; token: (refresh?: boolean) => Promise<string>; socket: (url: string) => WebSocket;
  persist: () => Promise<unknown>; changed: () => void; stale: () => void; now: () => number;
}
export class GuestRoom {
  socket: WebSocket | null = null; connected = false; host: string | null = null; hostSeen = 0;
  removed = false; deleted = false; left_org = false; problem: string | null = null;
  private stopped = false; private backoff = 1000; private timer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>; private heard = 0; private sent = new Set<string>();
  private frames = Promise.resolve(); private rejoin = false;
  constructor(readonly store: BrowserStore, readonly sub: string, public record: RoomRecord, readonly env: GuestEnv) {}
  async save() { try { await this.store.write(this.sub, this.record); } catch (e) { this.stop(); this.env.stale(); throw e; } }
  async redeem(persist = true) {
    const r = await this.env.fetch(`${this.record.relay}/api/rooms/${this.record.room}/redeem`, { method: 'POST', headers: { authorization: `Bearer ${await this.env.token()}`, 'content-type': 'application/json' }, body: JSON.stringify({ invite: this.record.secret, name: this.record.name }) });
    if (!r.ok) {
      if (r.status === 403 || r.status === 410) await this.store.removePending(this.sub, this.record);
      const code = await r.json().then(v => v?.error).catch(() => '');
      const message = code === 'removed' ? 'The host removed you from this project. Ask them for a new invite.' : code === 'not_member' ? "This link can't let your Yoke account in. Ask the host for a new link." : r.status === 410 ? 'This invite has expired. Ask the host for a new link.' : r.status === 403 ? "This invite was already used, or isn't valid. Ask the host for a new link." : "Yoke couldn't join this project just now. Try again.";
      throw new Error(message);
    }
    const reply = await r.json();
    if (typeof reply.member !== 'string' || typeof reply.name !== 'string') throw new Error("Yoke couldn't join this project just now. Try again.");
    this.record.access = reply.role; this.record.admitted = !!reply.admitted; this.record.member = reply.member; this.record.name = reply.name ?? this.record.name;
    delete this.record.secret;
    if (persist) { await this.save(); await this.env.persist(); }
  }
  async connect(refresh = false) {
    if (this.stopped) return;
    if (!await this.store.valid(this.sub)) { this.stop(); this.env.stale(); return; }
    try {
      const token = await this.env.token(refresh);
      if (this.stopped) return;
      const ws = this.env.socket(`${this.record.relay.replace(/^http/, 'ws')}/api/rooms/${this.record.room}/ws`);
      this.socket = ws; this.heard = this.env.now(); this.sent.clear();
      ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token, since: this.record.last_seq ?? 0 }));
      // A frame left over from a socket given up for the key's rejoin waits for the relay's replay.
      ws.onmessage = e => { this.heard = this.env.now(); this.frames = this.frames.then(() => ws === this.socket ? this.onFrame(JSON.parse(String(e.data))) : undefined).catch(() => { this.problem = 'Messages could not be opened. Ask the host for a new link.'; this.env.changed(); }); };
      ws.onclose = e => { this.socket = null; this.connected = false; clearInterval(this.heartbeat); void this.closed(e.code, e.reason); };
      ws.onerror = () => ws.close();
      this.heartbeat = setInterval(() => {
        // Web browsers cannot send protocol ping frames. Reconnect after silence to probe the relay.
        if (this.env.now() - this.heard >= 60000) ws.close();
        // A guest let in by the relay hears the host and never reconnects, so it asks again from here.
        else if (this.connected && this.waiting()) void this.ask().catch(() => {});
        this.env.changed();
      }, 20000);
    } catch { this.retry(refresh); }
  }
  private retry(refresh = false) {
    if (this.stopped || this.removed) return;
    this.timer = setTimeout(() => void this.connect(refresh), this.backoff); this.backoff = Math.min(30000, this.backoff * 2);
  }
  async closed(code: number, reason = '') {
    this.env.changed();
    if (this.stopped) return;
    // The key came: connect again at once, so the relay replays what came while waiting for it.
    if (this.rejoin) { this.rejoin = false; void this.connect(); return; }
    if ((code === 4003 || (code === 4001 && reason === 'unauthorized')) && this.record.secret) {
      try { await this.redeem(); this.retry(); } catch (e) { this.problem = (e as Error).message; this.env.changed(); } return;
    }
    if (code === 4005 || code === 4004 || code === 4003 || (code === 4001 && reason === 'unauthorized')) {
      this.removed = true; this.deleted = code === 4005; this.left_org = code === 4004; this.env.changed(); return;
    }
    this.retry(code === 4002 || code === 4013);
  }
  async onFrame(f: Record<string, any>) {
    if (this.stopped) return;
    if (f.type === 'hello') {
      this.connected = true; this.backoff = 1000; this.host = typeof f.host === 'string' ? f.host : null;
      const admitted = !!f.admitted; if (admitted && !this.record.admitted) this.sent.clear();
      this.record.admitted = admitted; this.record.access = f.access; this.record.member = f.member;
      if (f.access === 'viewer') for (const pending of this.record.outbox ?? []) {
        if (!pending.ack) pending.ack = { status: 'refused', error: 'Viewers can read this project but cannot send messages.' };
      }
      if (this.record.secret) { delete this.record.secret; await this.env.persist(); }
      await this.save(); await this.ask(); await this.flush(); this.env.changed(); return;
    }
    if (!this.host || f.from !== this.host || (f.seq !== undefined && f.seq <= (this.record.last_seq ?? 0))) return;
    if (!['event', 'beads', 'agents', 'presence', 'ack'].includes(f.type)) return;
    if (isKeywrap(String(f.body))) { await this.onKey(String(f.body), f.seq); return; }
    // Not readable yet. `last_seq` stays put, so the relay replays it once the key comes.
    if (this.waiting()) { if (f.type === 'presence') { this.hostSeen = this.env.now(); this.env.changed(); } return; }
    const opened = open(parseKey(this.record.key)!, 'host', f.type, this.record.room, f.body);
    const body = JSON.parse(new TextDecoder().decode(opened.plain));
    if (f.type === 'presence') { this.hostSeen = this.env.now(); this.env.changed(); return; }
    if (f.type === 'event' && /^e\d+$/.test(opened.id)) (this.record.events ??= {})[opened.id] ??= body;
    if (f.type === 'beads') this.record.beads = body;
    if (f.type === 'agents') this.record.agents = body;
    if (f.type === 'ack' && body.id === opened.id) {
      const p = this.record.outbox?.find(p => p.id === body.id); if (p) p.ack = body.ack;
    }
    const shown = new Set(Object.values(this.record.events ?? {}).map(e => (e as { id?: string }).id));
    this.record.outbox = this.record.outbox?.filter(p => p.ack?.status !== 'sent' || !shown.has(p.ack.message));
    this.hostSeen = this.env.now();
    if (typeof f.seq === 'number') this.record.last_seq = f.seq;
    await this.save(); this.env.changed();
  }
  /** Whether this guest's link had no room key and the host's app hasn't handed it over yet. */
  waiting() { return !!this.record.key_ask; }
  /** Without the key only the ask for it goes. The host keeps it and wraps the key at Admit. A
   * browser reconnects after a minute's silence and the relay holds 20 asks a day, so it goes again
   * only every two hours: enough for one lost on the way, or one the relay let go after a day. */
  private async ask() {
    const { key_ask, key_token, room, member, key_asked } = this.record;
    if (!key_ask || !key_token || !member || !this.socket) return;
    // Kept with the room, so a reload doesn't ask sooner. A clock set back counts as long ago.
    const age = key_asked === undefined ? Infinity : this.env.now() - key_asked;
    if (age >= 0 && age < ASK_EVERY) return;
    const body = askBody(key_ask, key_token, room, member);
    if (!body) return;
    this.socket.send(JSON.stringify({ v: 1, type: 'send', body }));
    this.record.key_asked = this.env.now(); await this.save();
  }
  /** The room key, wrapped to this guest's one-time key. Another guest's, or one after the key came, is passed over. */
  private async onKey(body: string, seq?: number) {
    const { key_ask, key_token, room, member } = this.record;
    if (!key_ask || !key_token || !member) {
      if (!key_ask && typeof seq === 'number') { this.record.last_seq = seq; await this.save(); }
      return;
    }
    const key = unwrap(key_ask, key_token, body, room, member);
    if (!key) return;
    this.record.key = key; delete this.record.key_ask; delete this.record.key_token; delete this.record.key_asked;
    await this.save(); await this.env.persist();
    // Frames already queued on this socket are dropped, so `last_seq` stays where the wait began.
    const old = this.socket; this.socket = null; this.connected = false;
    // A socket already gone has its own reconnect coming, which starts from the same place.
    if (old) { this.rejoin = true; old.close(); }
    this.env.changed();
  }
  async send(text: string, context?: unknown, cook?: string) {
    if (!text.trim()) throw new Error('Say something first.');
    if (this.waiting()) throw new Error('Wait for the host to let you in first.');
    if (this.record.access === 'viewer') throw new Error('Viewers can read this project but cannot send messages.');
    if (this.removed) throw new Error('The host removed you from this project.');
    if (!this.record.admitted && (this.record.outbox?.length ?? 0) >= 20) throw new Error('Wait for the host to let you in before sending more.');
    const pending: Pending = { id: crypto.randomUUID().replace(/-/g, ''), text, at: this.env.now(), ...(context ? { context } : {}), ...(cook ? { cook } : {}) };
    const bytes = encodeSend(pending).length;
    if (pending.id.length + 4 + Math.ceil((bytes + 40) * 4 / 3) > 256 * 1024) throw new Error("That's too long to send in one message.");
    (this.record.outbox ??= []).push(pending);
    try { await this.save(); } catch (e) { this.record.outbox = this.record.outbox.filter(p => p.id !== pending.id); throw e; }
    await this.flush(); this.env.changed(); return pending.id;
  }
  async flush() {
    if (!this.connected || this.waiting() || this.record.access === 'viewer' || !await this.store.valid(this.sub)) return;
    for (const p of this.record.outbox ?? []) {
      if (p.ack || this.sent.has(p.id)) continue;
      const body = seal(parseKey(this.record.key)!, 'guest', 'send', this.record.room, p.id, encodeSend(p));
      this.socket?.send(JSON.stringify({ v: 1, type: 'send', body })); this.sent.add(p.id);
    }
  }
  stop() { this.stopped = true; clearTimeout(this.timer); clearInterval(this.heartbeat); this.socket?.close(); this.socket = null; this.connected = false; }
  /** The host's own name and photo, sent with their agents; null from a Yoke that doesn't (`shared_host` in guest.rs). */
  sharedHost() { const h = (this.record.agents as any)?.host; return typeof h?.name === 'string' && h.name.trim() ? { name: h.name as string, photo: h.photo as string | null } : null; }
  view() { const { key_ask: _secret, key_token: _token, key_asked: _asked, ...record } = this.record; return { ...record, admitted: !!record.admitted && !this.waiting(), host: this.sharedHost(), connected: this.connected, host_online: this.connected && this.env.now() - this.hostSeen < 45000, removed: this.removed, deleted: this.deleted, left_org: this.left_org, problem: this.problem, outbox: this.record.outbox ?? [], omitted_beads: (this.record.beads as any)?.omitted ?? 0 }; }
}
