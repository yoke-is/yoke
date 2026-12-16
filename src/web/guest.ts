import { parseKey, validId, seal, open } from './seal';
import { BrowserStore, type RoomRecord, type Pending } from './store';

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
  const key = field('k'), secret = field('i');
  // A single-use invite carries no room key, and only the Mac app can ask the host for it.
  if (!key && parseKey(field('w'))) throw new Error('This invite opens only in Yoke for Mac. Paste the link there.');
  if (!parseKey(key) || !validId(secret)) throw new Error("This invite link is damaged: its key doesn't read. Ask the host to copy it again.");
  return { room, relay, key, secret };
}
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
  private frames = Promise.resolve();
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
      ws.onmessage = e => { this.heard = this.env.now(); this.frames = this.frames.then(() => this.onFrame(JSON.parse(String(e.data)))).catch(() => { this.problem = 'Messages could not be opened. Ask the host for a new link.'; this.env.changed(); }); };
      ws.onclose = e => { this.socket = null; this.connected = false; clearInterval(this.heartbeat); void this.closed(e.code, e.reason); };
      ws.onerror = () => ws.close();
      this.heartbeat = setInterval(() => {
        // Web browsers cannot send protocol ping frames. Reconnect after silence to probe the relay.
        if (this.env.now() - this.heard >= 60000) ws.close();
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
      await this.save(); await this.flush(); this.env.changed(); return;
    }
    if (!this.host || f.from !== this.host || (f.seq !== undefined && f.seq <= (this.record.last_seq ?? 0))) return;
    if (!['event', 'beads', 'agents', 'presence', 'ack'].includes(f.type)) return;
    // The room key wrapped for someone whose link had none. A link that opens here carries it.
    if (String(f.body).startsWith('keywrap.')) return;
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
  async send(text: string, context?: unknown, cook?: string) {
    if (!text.trim()) throw new Error('Say something first.');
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
    if (!this.connected || this.record.access === 'viewer' || !await this.store.valid(this.sub)) return;
    for (const p of this.record.outbox ?? []) {
      if (p.ack || this.sent.has(p.id)) continue;
      const body = seal(parseKey(this.record.key)!, 'guest', 'send', this.record.room, p.id, encodeSend(p));
      this.socket?.send(JSON.stringify({ v: 1, type: 'send', body })); this.sent.add(p.id);
    }
  }
  stop() { this.stopped = true; clearTimeout(this.timer); clearInterval(this.heartbeat); this.socket?.close(); this.socket = null; this.connected = false; }
  /** The host's own name and photo, sent with their agents; null from a Yoke that doesn't (`shared_host` in guest.rs). */
  sharedHost() { const h = (this.record.agents as any)?.host; return typeof h?.name === 'string' && h.name.trim() ? { name: h.name as string, photo: h.photo as string | null } : null; }
  view() { return { ...this.record, host: this.sharedHost(), connected: this.connected, host_online: this.connected && this.env.now() - this.hostSeen < 45000, removed: this.removed, deleted: this.deleted, left_org: this.left_org, problem: this.problem, outbox: this.record.outbox ?? [], omitted_beads: (this.record.beads as any)?.omitted ?? 0 }; }
}
