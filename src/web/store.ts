/** Browser ownership and room writes share a transaction, so a purge fences stale tabs. */
export interface BrowserRecord { sub: string; name: string; signedIn: boolean }
export interface RoomRecord {
  room: string; relay: string; key: string; name: string; secret?: string; member?: string;
  last_seq?: number; events?: Record<string, unknown>; beads?: unknown; agents?: unknown;
  outbox?: Pending[]; admitted?: boolean; access?: string;
  /** A link with no room key: the one-time token from its `&w=`, and this browser's one-time
   * X25519 secret for the host's app to wrap the key to, and when it last asked. All go once the key comes. */
  key_token?: string; key_ask?: string; key_asked?: number;
}
export interface Pending { id: string; text: string; at: number; context?: unknown; cook?: string; ack?: { status: string; error?: string; message?: string } }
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
  async snapshot() { return this.transaction(async (record, rooms) => ({ record, rooms, unsent: rooms.reduce((n, r) => n + (r.outbox ?? []).filter(p => !p.ack || ['waiting', 'held'].includes(p.ack.status)).length, 0) })); }
  async valid(sub: string) { return this.transaction(async r => !!sub && r?.sub === sub && r.signedIn); }
  async rooms(sub: string) { return this.transaction(async (r, rooms) => sub && r?.sub === sub && r.signedIn ? rooms : []); }
  async signIn(person: BrowserRecord, expected?: string) {
    return this.transaction(async (old, rooms, tx) => {
      const fingerprint = JSON.stringify({ old, rooms: rooms.map(r => [r.room, r.secret, r.outbox]) });
      if (old && old.sub !== person.sub && rooms.length && expected !== fingerprint) return { confirm: fingerprint, old, unsent: rooms.reduce((n, r) => n + (r.outbox?.filter(p => !p.ack || ['waiting', 'held'].includes(p.ack.status)).length ?? 0), 0) };
      if (old?.sub !== person.sub) tx.objectStore('rooms').clear();
      tx.objectStore('browser').put({ ...person, signedIn: true }, 'person');
      return { previous: old?.sub !== person.sub ? old?.sub : undefined };
    });
  }
  async write(sub: string, room: RoomRecord | string) {
    return this.transaction(async (r, _rooms, tx) => {
      if (!sub || r?.sub !== sub || !r.signedIn) throw new Error('Sign in again.');
      if (typeof room === 'string') tx.objectStore('rooms').delete(room); else tx.objectStore('rooms').put(room);
    });
  }
  async stageJoin(sub: string, pending: RoomRecord) {
    return this.transaction(async (r, rooms, tx) => {
      if (!sub || r?.sub !== sub || !r.signedIn) throw new Error('Sign in again.');
      // A repeated link must never replace a working room with an unredeemed invite.
      const existing = rooms.find(room => room.room === pending.room);
      if (!existing) tx.objectStore('rooms').put(pending);
      return existing;
    });
  }
  async removePending(sub: string, pending: RoomRecord) {
    return this.transaction(async (r, rooms, tx) => {
      if (!sub || r?.sub !== sub || !r.signedIn) throw new Error('Sign in again.');
      const current = rooms.find(room => room.room === pending.room);
      if (current && !current.member && current.secret === pending.secret && current.key === pending.key && current.relay === pending.relay) tx.objectStore('rooms').delete(pending.room);
    });
  }
  async commitJoin(sub: string, joined: RoomRecord) {
    return this.transaction(async (r, rooms, tx) => {
      if (!sub || r?.sub !== sub || !r.signedIn) throw new Error('Sign in again.');
      const current = rooms.find(room => room.room === joined.room);
      const room = current?.key === joined.key && current.relay === joined.relay ? { ...current, ...joined } : { ...joined };
      delete room.secret; tx.objectStore('rooms').put(room); return room;
    });
  }
  async signOut(sub: string, forget = false) {
    return this.transaction(async (r, rooms, tx) => {
      if (!sub || r?.sub !== sub) return;
      if (forget) { tx.objectStore('rooms').clear(); tx.objectStore('browser').delete('person'); return; }
      tx.objectStore('browser').put({ ...r, signedIn: false }, 'person');
      for (const room of rooms) {
        const { room: id, relay, key, member, name, secret, key_token, key_ask, key_asked } = room;
        tx.objectStore('rooms').put({ room: id, relay, key, member, name, ...(secret ? { secret } : {}), ...(key_ask ? { key_token, key_ask, key_asked } : {}) });
      }
    });
  }
}
