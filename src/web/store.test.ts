import { afterEach, describe, it, expect, vi } from 'vitest';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { BrowserStore } from './store';
const person = (sub: string) => ({ sub, name: sub, signedIn: true });
const record = { room: 'room', relay: 'https://yoke.is', key: 'test-key', name: 'Project', member: 'member', events: { e1: 'private' }, beads: {}, agents: {}, outbox: [{ id: 'message', text: 'unsent', at: 1 }] };
describe('browser ownership transactions', () => {
  it("a Help ticket's link saved before is gone from the saved room, and people's own words stay", async () => {
    const s = await BrowserStore.open(new IDBFactory()); await s.signIn(person('A'));
    const text = 'Filed. Your ticket is at https://yoke.is/support/t/#0123456789abcdef0123456789abcdef0123456789abcdef. The Yoke team replies.';
    const mine = { type: 'bot', id: 'm1', alias: 'help', role: 'me', text };
    await s.write('A', { ...record, events: { e1: { type: 'bot', id: 'm1', alias: 'help', role: 'bot', text }, e2: mine } });
    const clean = { e1: expect.objectContaining({ text: 'Filed. Your ticket is at a private link. The Yoke team replies.' }), e2: mine };
    expect((await s.rooms('A'))[0].events).toEqual(clean);
    expect((await s.snapshot()).rooms[0].events).toEqual(clean);
  });
  it('purges content, preserves keys, and refuses stale writes', async () => {
    const s = await BrowserStore.open(new IDBFactory()); await s.signIn(person('A')); await s.write('A', record);
    await s.signOut('A'); await expect(s.write('A', record)).rejects.toThrow('Log in again');
    expect(await s.rooms('A')).toEqual([]);
    await s.signIn(person('A')); expect(await s.rooms('A')).toEqual([{ room: 'room', relay: record.relay, key: record.key, member: 'member', name: 'Project', join_id: expect.any(String) }]);
  });
  it('requires a current switch confirmation and keeps B safe from A sign-out', async () => {
    const s = await BrowserStore.open(new IDBFactory()); await s.signIn(person('A')); await s.write('A', record);
    const first = await s.signIn(person('B')); expect(first.unsent).toBe(1);
    await s.write('A', { ...record, outbox: [] });
    const retry = await s.signIn(person('B'), first.confirm); expect(retry.confirm).toBeTruthy();
    await s.signIn(person('B'), retry.confirm); await s.write('B', record); await s.signOut('A');
    expect(await s.rooms('A')).toEqual([]); expect(await s.rooms('B')).toHaveLength(1);
    await s.signOut('B', true); expect((await s.snapshot()).record).toBeUndefined(); expect((await s.snapshot()).rooms).toEqual([]);
  });
  it('serializes competing sign-ins and a purge racing a write', async () => {
    const s = await BrowserStore.open(new IDBFactory()); await s.signIn(person('A'));
    await Promise.all([s.write('A', record), s.signOut('A')]);
    expect((await s.snapshot()).rooms[0].events).toBeUndefined();
    await expect(s.write('', record)).rejects.toThrow();
  });
  it('rejects a late redeem even if the same room was added again', async () => {
    const s = await BrowserStore.open(new IDBFactory());
    await s.signIn(person('A'));
    const invite = { room: 'r', relay: record.relay, key: record.key, secret: 'invite', name: 'A' };
    const old = (await s.stageJoin('A', invite)).record;
    await s.removeRoom('A', old);
    const current = (await s.stageJoin('A', invite)).record;
    const joined = { name: 'Alice', member: 'member', admitted: true, access: 'viewer' };
    await expect(s.commitJoin('A', old, joined)).rejects.toThrow('no longer has this project open');
    expect(await s.rooms('A')).toEqual([current]);
    expect(await s.commitJoin('A', current, joined)).toMatchObject({ member: 'member', join_id: current.join_id });
  });
  it('fences old room writers after signing back into the same account', async () => {
    const s = await BrowserStore.open(new IDBFactory());
    await s.signIn(person('A'));
    await s.write('A', record);
    const [old] = await s.rooms('A');
    await s.signOut('A');
    await s.signIn(person('A'));
    await expect(s.updateRoom('A', old, room => { room.events = old.events; })).rejects.toThrow('no longer has this project open');
    expect((await s.rooms('A'))[0].events).toBeUndefined();
  });
});

describe('what a refresh reads', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  /** The saved projects read whole while `run` runs, by id; `all` for a read of every one. */
  async function readWhole(run: () => Promise<unknown>) {
    const read: string[] = [];
    const { get, getAll } = IDBObjectStore.prototype;
    const one = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key) {
      if (this.name === 'rooms') read.push(String(key));
      return get.call(this, key);
    });
    const every = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === 'rooms') read.push('all');
      return getAll.apply(this, args);
    });
    try { await run(); } finally { one.mockRestore(); every.mockRestore(); }
    return read;
  }
  const saved = (room: string, text = 'hello') => ({ ...record, room, join_id: `join-${room}`, events: { e1: { type: 'bot', id: 'm1', text } } });
  /** Two tabs of one browser, each of which has read both projects. */
  async function tabs() {
    const disk = new IDBFactory(), here = await BrowserStore.open(disk), there = await BrowserStore.open(disk);
    await here.signIn(person('A')); await here.write('A', saved('one')); await here.write('A', saved('two'));
    await here.rooms('A'); await there.rooms('A');
    return { here, there };
  }
  const texts = async (s: BrowserStore) => Object.fromEntries((await s.rooms('A')).map(r => [r.room, (r.events?.e1 as { text: string }).text]));
  const say = (text: string) => (r: { events?: Record<string, unknown> }) => { r.events!.e1 = { type: 'bot', id: 'm1', text }; };
  /** A write by a tab opened before this version, which leaves no mark. */
  const oldTab = (s: BrowserStore, write: (rooms: globalThis.IDBObjectStore) => void) => new Promise<void>((resolve, reject) => {
    const tx = s.db.transaction(['browser', 'rooms'], 'readwrite');
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
    write(tx.objectStore('rooms'));
  });

  it('no saved project again while nothing changed', async () => {
    const { here } = await tabs();
    expect(await readWhole(async () => { await here.rooms('A'); await here.valid('A'); })).toEqual([]);
    expect(await texts(here)).toEqual({ one: 'hello', two: 'hello' });
  });
  it('only the project another tab changed, and shows the change', async () => {
    const { here, there } = await tabs();
    await there.updateRoom('A', saved('two'), say('from the other tab'));
    expect(await readWhole(() => here.rooms('A'))).toEqual(['two']);
    expect(await texts(here)).toEqual({ one: 'hello', two: 'from the other tab' });
  });
  it('only the project being changed, when one is', async () => {
    const { here } = await tabs();
    expect(await readWhole(() => here.updateRoom('A', saved('one'), say('mine')))).toEqual(['one']);
    expect(await texts(here)).toEqual({ one: 'mine', two: 'hello' });
  });
  it('a project another tab left, joined or joined again', async () => {
    const { here, there } = await tabs();
    await there.removeRoom('A', saved('one'));
    await there.write('A', saved('three'));
    expect(await texts(here)).toEqual({ two: 'hello', three: 'hello' });
    await there.removeRoom('A', saved('two'));
    await there.write('A', { ...saved('two', 'second time'), join_id: 'again' });
    expect(await texts(here)).toEqual({ two: 'second time', three: 'hello' });
  });
  it("nothing of the last account's after another signs in, or of this one's after signing out", async () => {
    const { here, there } = await tabs();
    await there.signOut('A');
    expect(await here.rooms('A')).toEqual([]);
    await there.signIn(person('A'));
    expect((await here.rooms('A')).map(r => r.events)).toEqual([undefined, undefined]);
    const { confirm } = await there.signIn(person('B'));
    await there.signIn(person('B'), confirm);
    expect(await here.rooms('A')).toEqual([]); expect(await here.rooms('B')).toEqual([]);
  });
  it('holds nothing of a project once it is left or its person signs out, and forgetting them leaves no trace', async () => {
    const { here, there } = await tabs();
    const held = (s: BrowserStore) => [...(s as unknown as { kept: Map<string, unknown> }).kept.keys()];
    await there.removeRoom('A', saved('one')); await here.rooms('A');
    expect(held(here)).toEqual(['two']);
    await there.signOut('A', true);
    expect(held(there)).toEqual([]);
    await here.rooms('A');
    expect(held(here)).toEqual([]);
    const left = await new Promise(resolve => { const r = here.db.transaction('browser').objectStore('browser').getAllKeys(); r.onsuccess = () => resolve(r.result); });
    expect(left).toEqual([]);
  });
  it('a sign-out while a read is under way neither fails the read nor leaves anything held', async () => {
    const { here, there } = await tabs();
    await there.updateRoom('A', saved('two'), say('new'));
    const { get } = IDBObjectStore.prototype;
    let out: Promise<unknown> | undefined;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key) {
      if (this.name === 'rooms') out ??= here.signOut('A');
      return get.call(this, key);
    });
    expect(await here.rooms('A')).toHaveLength(2);
    spy.mockRestore();
    expect(out).toBeDefined(); await out;
    expect([...(here as unknown as { kept: Map<string, unknown> }).kept.keys()]).toEqual([]);
  });
  it('a project left here and joined again in an older tab', async () => {
    const { here, there } = await tabs();
    await there.removeRoom('A', saved('one'));
    await oldTab(there, rooms => { rooms.put({ ...saved('one', 'joined again'), join_id: 'again' }); });
    expect(await texts(here)).toEqual({ one: 'joined again', two: 'hello' });
  });
  it('gives each caller its own copy, so changing one changes nothing kept', async () => {
    const { here } = await tabs();
    const [mine] = await here.rooms('A');
    say('scribble')(mine); mine.outbox!.length = 0; delete mine.member;
    expect((await here.rooms('A'))[0]).toEqual(saved('one'));
    expect((await here.snapshot()).rooms[0]).toEqual(saved('one'));
  });
  it("an older tab's added and removed projects at once, and its other changes when asked afresh or after five minutes", async () => {
    const { here } = await tabs();
    await oldTab(here, rooms => { rooms.delete('two'); rooms.put(saved('three')); });
    expect(await texts(here)).toEqual({ one: 'hello', three: 'hello' });
    await oldTab(here, rooms => { rooms.put(saved('one', 'older tab')); });
    expect((await here.rooms('A', true))[0].events).toEqual(saved('one', 'older tab').events);
    await oldTab(here, rooms => { rooms.put(saved('one', 'older tab again')); });
    const now = performance.now();
    vi.spyOn(performance, 'now').mockReturnValue(now + 5 * 60_000 + 1);
    expect(await texts(here)).toEqual({ one: 'older tab again', three: 'hello' });
  });
});
