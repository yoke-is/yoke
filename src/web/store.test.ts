import { describe, it, expect } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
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
