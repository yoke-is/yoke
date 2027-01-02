import { cleanTicketLink } from './helpTickets';
/** Browser ownership and room writes share a transaction, so a purge fences stale tabs. */
export interface BrowserRecord { sub: string; name: string; signedIn: boolean }
export interface RoomRecord {
  registry?: import('../registryLogic').Registry;
  room: string; relay: string; key: string; name: string; secret?: string; member?: string;
  projectName?: string; join_id?: string; membership?: string;
  last_seq?: number; events?: Record<string, unknown>; beads?: unknown; agents?: unknown;
  outbox?: Pending[]; admitted?: boolean; access?: string;
  /** A link with no room key: the one-time token from its `&w=`, and this browser's one-time
   * X25519 secret for the host's app to wrap the key to, and when it last asked. All go once the key comes. */
  key_token?: string; key_ask?: string; key_asked?: number;
  /** A newer invite opened while this join was pending, redeemed only if the relay has no membership
   * from the first one, or while this person, already in, waits for the room key. */
  fallback?: Invite;
  /** How often this browser has asked to join with the saved invite, or once in with the newer one, in any tab. */
  tries?: number;
  /** The channels the host's app says this person can read, the keys of their private ones (oldest
   * first), private messages no key has opened yet, and when this browser last said it reads them. */
  shared?: import('./channels').SharedChannels; channel_keys?: Record<string, string[]>; sealed?: string[]; reads_said?: number;
}
export type Invite = Pick<RoomRecord, 'secret' | 'key' | 'key_token' | 'key_ask'>;
/** Swap a pending join over to its newer invite, keeping its history and outbox. */
export function takeFallback(room: RoomRecord) {
  const next = room.fallback;
  if (!next || !room.secret || room.member) return;
  delete room.fallback;
  delete room.tries;
  room.secret = next.secret;
  takeKey(room, next);
}
function takeKey(room: RoomRecord, next: Invite) {
  room.key = next.key ?? room.key;
  delete room.key_token; delete room.key_ask; delete room.key_asked;
  if (next.key_token && next.key_ask) { room.key_token = next.key_token; room.key_ask = next.key_ask; }
}
export interface Pending { id: string; text: string; at: number; context?: unknown; cook?: string; agent?: { member: string; name: string }; channel?: string; ack?: { status: string; error?: string; message?: string } }
export const sameJoin = (a: RoomRecord, b: RoomRecord) => a.room === b.room && a.relay === b.relay && a.join_id === b.join_id;
export class RoomChangedError extends Error {
  constructor() { super('This browser no longer has this project open. Open it again or ask the owner for a new link.'); }
}
/** The newer invite of someone who is in and still waits for the room key. */
export const newerInvite = (room: RoomRecord) => (room.member && !room.secret && room.key_ask ? room.fallback : undefined);
export function dropNewer(room: RoomRecord, next: Invite) {
  if (room.fallback?.secret === next.secret) { delete room.fallback; delete room.tries; }
}
/** Whether the room needs nothing more from `next`: the key came, or another tab put its ask in place. */
export const hasTaken = (room: RoomRecord, next: Invite) => !room.key_ask || (!!next.key_token && room.key_token === next.key_token);
/** The relay took `next`: the key is asked for with it from now on, and all else in the room stays. */
export function takeNewer(room: RoomRecord, next: Invite) {
  dropNewer(room, next);
  if (!hasTaken(room, next)) takeKey(room, next);
}
/** `to`: its channel was private when it was written, as the host's app is told (`toPeople`), so it
 *  stays that channel's people's though the channel is opened, or is for others, before it gets there. Empty
 *  when it was open; none from an app that didn't note it. */
export interface Pending { to?: string }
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
/** A new mark for each saved project at every write to it, so a tab can tell which it must read again. */
type Marks = Record<string, string>;
/** Where the marks are, in `browser`: beside the person, whose record is as small. */
const MARKS = 'marks';
/** A tab opened before there were marks leaves none, so what is kept is read again after this long. */
const KEPT_FOR = 5 * 60_000;
/** The part of a transaction its action writes with. `rooms` leaves the marks. */
interface Writes {
  objectStore(name: 'rooms'): { put(room: RoomRecord): unknown; delete(id: string): unknown; clear(): unknown };
  objectStore(name: 'browser'): IDBObjectStore;
}
/** A copy to change freely. It shares the texts, pictures included, which can't be changed. */
function copyOf<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copyOf) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, copyOf(v)])) as T;
}
export class BrowserStore {
  /** The saved projects as this tab last read them, each with its mark then. */
  private kept = new Map<string, { room: RoomRecord; mark?: string; at: number }>();
  constructor(readonly db: IDBDatabase) {}
  static async open(factory: IDBFactory = indexedDB, name = 'yoke-web') {
    const r = factory.open(name, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('browser'); r.result.createObjectStore('rooms', { keyPath: 'room' }); };
    return new BrowserStore(await request(r));
  }
  /** `only`: the one project whose record `action` needs, '' for none. Without it, it gets them all. */
  async transaction<T>(action: (record: BrowserRecord | undefined, rooms: RoomRecord[], tx: Writes, saved: IDBObjectStore, marks: Marks) => Promise<T>, only?: string) {
    const tx = this.db.transaction(['browser', 'rooms'], 'readwrite');
    const done = new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('Storage transaction aborted')); });
    try {
      const browser = tx.objectStore('browser'), saved = tx.objectStore('rooms');
      const [record, marked, rooms] = await Promise.all([
        request(browser.get('person')) as Promise<BrowserRecord | undefined>,
        request(browser.get(MARKS)) as Promise<Marks | undefined>,
        only === undefined ? request(saved.getAll()) as Promise<RoomRecord[]>
          : only ? request(saved.get(only)).then((room?: RoomRecord) => (room ? [room] : [])) : [],
      ]);
      const marks = marked ?? {};
      const writes = {
        put: (room: RoomRecord) => { saved.put(room); marks[room.room] = crypto.randomUUID(); browser.put(marks, MARKS); },
        delete: (id: string) => { saved.delete(id); delete marks[id]; browser.put(marks, MARKS); },
        clear: () => { saved.clear(); for (const id of Object.keys(marks)) delete marks[id]; browser.delete(MARKS); },
      };
      const result = await action(record, rooms, { objectStore: (name: string) => (name === 'rooms' ? writes : browser) } as Writes, saved, marks);
      await done; return result;
    } catch (e) { try { tx.abort(); } catch { /* already completed */ } await done.catch(() => {}); throw e; }
  }
  async snapshot() { return this.transaction(async (record, rooms) => ({ record, rooms, fingerprint: fingerprint(record, rooms), unsent: unsent(rooms) })); }
  async valid(sub: string) { return this.transaction(async r => !!sub && r?.sub === sub && r.signedIn, ''); }
  /** Every saved project. It reads from storage only those this tab hasn't kept as they are now; `fresh` reads them all. */
  async rooms(sub: string, fresh = false) {
    return this.transaction(async (r, _none, tx, saved, marks) => {
      if (!sub || r?.sub !== sub || !r.signedIn) { this.kept.clear(); return []; }
      const ids = await request(saved.getAllKeys()) as string[], now = performance.now();
      for (const id of this.kept.keys()) if (!ids.includes(id)) this.kept.delete(id);
      const stale = ids.filter(id => {
        const had = this.kept.get(id);
        return fresh || !had || had.mark !== marks[id] || now - had.at >= KEPT_FOR;
      });
      for (const room of await Promise.all(stale.map(id => request(saved.get(id)) as Promise<RoomRecord>))) {
        // Lines saved before the host's app kept ticket links to itself.
        if (Object.values(room.events ?? {}).filter(cleanTicketLink).length) tx.objectStore('rooms').put(room);
        this.kept.set(room.room, { room, mark: marks[room.room], at: now });
      }
      return ids.map(id => copyOf(this.kept.get(id)!.room));
    }, '');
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
  /** `newer`, for someone who is in and waits for the room key: which invite is to be redeemed now, this
   *  one, or first an `earlier` one that an answer which never came may have used. */
  async stageJoin(sub: string, pending: RoomRecord): Promise<{ record: RoomRecord; existing: boolean; newer?: 'this' | 'earlier' }> {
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
        if (existing.member && !existing.secret && existing.relay === pending.relay && !hasTaken(existing, pending)) {
          if (existing.fallback?.secret === pending.secret) return { record: existing, existing: true, newer: 'this' };
          if (existing.fallback && existing.tries) return { record: existing, existing: true, newer: 'earlier' };
          const { secret, key, key_token, key_ask } = pending;
          existing.fallback = { secret, key, ...(key_token && key_ask ? { key_token, key_ask } : {}) };
          tx.objectStore('rooms').put(existing);
          return { record: existing, existing: true, newer: 'this' };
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
    }, expected.room);
  }
  async removeRoom(sub: string, expected: RoomRecord) {
    return this.transaction(async (r, rooms, tx) => {
      signedIn(r, sub);
      const room = currentJoin(rooms, expected);
      tx.objectStore('rooms').delete(room.room);
      return room;
    });
  }
  async commitJoin(sub: string, pending: RoomRecord, joined: Pick<RoomRecord, 'access' | 'admitted' | 'member' | 'name' | 'membership'>) {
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
      this.kept.clear();
      if (expected !== undefined && fingerprint(r, rooms) !== expected) return false;
      if (!r && !sub) { beforePurge?.(); return true; }
      if (!sub || !r || r.sub !== sub) return false;
      beforePurge?.();
      if (forget) { tx.objectStore('rooms').clear(); tx.objectStore('browser').delete('person'); return true; }
      tx.objectStore('browser').put({ ...r, signedIn: false }, 'person');
      for (const room of rooms) {
        const { room: id, relay, key, member, name, secret, projectName, key_token, key_ask, key_asked, fallback, tries, membership } = room;
        tx.objectStore('rooms').put({ room: id, relay, key, member, name, membership, join_id: crypto.randomUUID(), ...(secret ? { secret } : {}), ...(secret && fallback ? { fallback } : {}), ...(projectName ? { projectName } : {}), ...(key_ask ? { key_token, key_ask, key_asked } : {}), ...(newerInvite(room) ? { fallback, tries } : {}) });
      }
      return true;
    });
  }
}
