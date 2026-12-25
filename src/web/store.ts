import { cleanTicketLink } from './helpTickets';
/** Browser ownership and room writes share a transaction, so a purge fences stale tabs. */
export interface BrowserRecord { sub: string; name: string; signedIn: boolean }
export interface RoomRecord {
  registry?: import('../registryLogic').Registry;
  room: string; relay: string; key: string; name: string; secret?: string; member?: string;
  projectName?: string; join_id?: string;
  last_seq?: number; events?: Record<string, unknown>; beads?: unknown; agents?: unknown;
  outbox?: Pending[]; admitted?: boolean; access?: string;
  /** A link with no room key: the one-time token from its `&w=`, and this browser's one-time
   * X25519 secret for the host's app to wrap the key to, and when it last asked. All go once the key comes. */
  key_token?: string; key_ask?: string; key_asked?: number;
  /** A newer invite opened while this join was pending. It is redeemed only if the relay has no
   * membership from the first one. */
  fallback?: Invite;
  /** How often this browser has asked to join with the saved invite, in any tab. */
  tries?: number;
  /** The channels the host's app says this person can read, the keys of their private ones (oldest
   * first), private messages no key has opened yet, and when this browser last said it reads them. */
  shared?: import('./channels').SharedChannels; channel_keys?: Record<string, string[]>; sealed?: string[]; reads_said?: number;
}
export type Invite = Pick<RoomRecord, 'secret' | 'key' | 'key_token' | 'key_ask'>;
/** Swap a pending join over to its newer invite, keeping its history and outbox. */
export function takeFallback(room: RoomRecord) {
  const next = room.fallback;
  if (!next) return;
  delete room.fallback;
  delete room.tries;
  if (!room.secret || room.member) return;
  room.secret = next.secret; room.key = next.key ?? room.key;
  delete room.key_token; delete room.key_ask; delete room.key_asked;
  if (next.key_token && next.key_ask) { room.key_token = next.key_token; room.key_ask = next.key_ask; }
}
export interface Pending { id: string; text: string; at: number; context?: unknown; cook?: string; agent?: { member: string; name: string }; channel?: string; ack?: { status: string; error?: string; message?: string } }
export const sameJoin = (a: RoomRecord, b: RoomRecord) => a.room === b.room && a.relay === b.relay && a.join_id === b.join_id;
export class RoomChangedError extends Error {
  constructor() { super('This browser no longer has this project open. Open it again or ask the owner for a new link.'); }
}
const fingerprint = (record: BrowserRecord | undefined, rooms: RoomRecord[]) =>
  JSON.stringify({ record, rooms: rooms.map(r => [r.room, r.relay, r.join_id, r.secret, r.outbox]) });
const unsent = (rooms: RoomRecord[]) =>
  rooms.reduce((n, r) => n + (r.outbox ?? []).filter(p => !p.ack || ['waiting', 'held'].includes(p.ack.status)).length, 0);
function signedIn(record: BrowserRecord | undefined, sub: string) {
  if (!sub || record?.sub !== sub || !record.signedIn) throw new Error('Log in again.');
}
function currentJoin(rooms: RoomRecord[], expected: RoomRecord) {
  const saved = rooms.find(room => sameJoin(room, expected));
  if (!saved) throw new RoomChangedError();
  return saved;
}
const request = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
export class BrowserStore {
  constructor(readonly db: IDBDatabase) {}
  static async open(factory: IDBFactory = indexedDB, name = 'yoke-web') {
    const r = factory.open(name, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('browser'); r.result.createObjectStore('rooms', { keyPath: 'room' }); };
    return new BrowserStore(await request(r));
  }
  async transaction<T>(action: (record: BrowserRecord | undefined, rooms: RoomRecord[], tx: IDBTransaction) => Promise<T>) {
    const tx = this.db.transaction(['browser', 'rooms'], 'readwrite');
    const done = new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('Storage transaction aborted')); });
    try {
      const [record, rooms] = await Promise.all([request(tx.objectStore('browser').get('person')) as Promise<BrowserRecord | undefined>, request(tx.objectStore('rooms').getAll()) as Promise<RoomRecord[]>]);
      const result = await action(record, rooms, tx); await done; return result;
    } catch (e) { try { tx.abort(); } catch { /* already completed */ } await done.catch(() => {}); throw e; }
  }
  async snapshot() { return this.transaction(async (record, rooms) => ({ record, rooms, fingerprint: fingerprint(record, rooms), unsent: unsent(rooms) })); }
  async valid(sub: string) { return this.transaction(async r => !!sub && r?.sub === sub && r.signedIn); }
  async rooms(sub: string) {
    return this.transaction(async (r, rooms, tx) => {
      if (!sub || r?.sub !== sub || !r.signedIn) return [];
      // Lines saved before the host's app kept ticket links to itself.
      for (const room of rooms) if (Object.values(room.events ?? {}).filter(cleanTicketLink).length) tx.objectStore('rooms').put(room);
      return rooms;
    });
  }
  async signIn(person: BrowserRecord, expected?: string) {
    return this.transaction(async (old, rooms, tx) => {
      const current = fingerprint(old, rooms);
      if (old && old.sub !== person.sub && rooms.length && expected !== current) return { confirm: current, old, unsent: unsent(rooms) };
      if (old?.sub !== person.sub) tx.objectStore('rooms').clear();
      tx.objectStore('browser').put({ ...person, signedIn: true }, 'person');
      return { previous: old?.sub !== person.sub ? old?.sub : undefined };
    });
  }
  async write(sub: string, room: RoomRecord | string) {
    return this.transaction(async (r, _rooms, tx) => {
      if (!sub || r?.sub !== sub || !r.signedIn) throw new Error('Log in again.');
      if (typeof room === 'string') tx.objectStore('rooms').delete(room); else tx.objectStore('rooms').put(room);
    });
  }
  async stageJoin(sub: string, pending: RoomRecord) {
    return this.transaction(async (r, rooms, tx) => {
      signedIn(r, sub);
      // A repeated link must never replace a working room with an unredeemed invite.
      const existing = rooms.find(room => room.room === pending.room);
      if (existing) {
        // A pending join keeps its own invite for hello's recovery and holds the newer one in reserve.
        if (existing.secret && !existing.member && pending.secret && pending.secret !== existing.secret && pending.secret !== existing.fallback?.secret) {
          const { secret, key, key_token, key_ask } = pending;
          existing.fallback = { secret, key, ...(key_token && key_ask ? { key_token, key_ask } : {}) };
          tx.objectStore('rooms').put(existing);
        }
        return { record: existing, existing: true };
      }
      const record = { ...pending, join_id: crypto.randomUUID() };
      tx.objectStore('rooms').put(record);
      return { record, existing: false };
    });
  }
  /** False when the join has moved on: finished in another tab, or given a newer invite. `gone`: the
   *  project itself is, so a newer invite is no use either. */
  async removePending(sub: string, pending: RoomRecord, gone = false) {
    return this.transaction(async (r, rooms, tx) => {
      signedIn(r, sub);
      const current = rooms.find(room => sameJoin(room, pending));
      const waits = !!current && !current.member && (gone || (!current.fallback && current.secret === pending.secret));
      if (waits) tx.objectStore('rooms').delete(pending.room);
      return !current || waits;
    });
  }
  /** Mutate the current incarnation with other tabs' edits already present. A read also fences a stale join. */
  async updateRoom(sub: string, expected: RoomRecord, mutate?: (room: RoomRecord) => void) {
    return this.transaction(async (r, rooms, tx) => {
      signedIn(r, sub);
      const room = currentJoin(rooms, expected);
      if (mutate) { mutate(room); tx.objectStore('rooms').put(room); }
      return room;
    });
  }
  async removeRoom(sub: string, expected: RoomRecord) {
    return this.transaction(async (r, rooms, tx) => {
      signedIn(r, sub);
      const room = currentJoin(rooms, expected);
      tx.objectStore('rooms').delete(room.room);
      return room;
    });
  }
  async commitJoin(sub: string, pending: RoomRecord, joined: Pick<RoomRecord, 'access' | 'admitted' | 'member' | 'name'>) {
    return this.updateRoom(sub, pending, room => {
      // A parallel hello can finish this join first. Keep its fresher membership in that case.
      if (!room.secret && room.member) return;
      if (!pending.secret || room.secret !== pending.secret) throw new RoomChangedError();
      Object.assign(room, joined);
      delete room.secret; delete room.fallback; delete room.tries;
    });
  }
  async signOut(sub: string, forget = false, expected?: string, beforePurge?: () => void): Promise<boolean> {
    return this.transaction(async (r, rooms, tx) => {
      if (expected !== undefined && fingerprint(r, rooms) !== expected) return false;
      if (!r && !sub) { beforePurge?.(); return true; }
      if (!sub || !r || r.sub !== sub) return false;
      beforePurge?.();
      if (forget) { tx.objectStore('rooms').clear(); tx.objectStore('browser').delete('person'); return true; }
      tx.objectStore('browser').put({ ...r, signedIn: false }, 'person');
      for (const room of rooms) {
        const { room: id, relay, key, member, name, secret, projectName, key_token, key_ask, key_asked, fallback } = room;
        tx.objectStore('rooms').put({ room: id, relay, key, member, name, join_id: crypto.randomUUID(), ...(secret ? { secret } : {}), ...(secret && fallback ? { fallback } : {}), ...(projectName ? { projectName } : {}), ...(key_ask ? { key_token, key_ask, key_asked } : {}) });
      }
      return true;
    });
  }
}
