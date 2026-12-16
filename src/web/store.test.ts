import { describe, it, expect } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { BrowserStore } from './store';
const person = (sub: string) => ({ sub, name: sub, signedIn: true });
const record = { room: 'room', relay: 'https://yoke.is', key: 'test-key', name: 'Project', member: 'member', events: { e1: 'private' }, beads: {}, agents: {}, outbox: [{ id: 'message', text: 'unsent', at: 1 }] };
describe('browser ownership transactions', () => {
  it('purges content, preserves keys, and refuses stale writes', async () => {
    const s = await BrowserStore.open(new IDBFactory()); await s.signIn(person('A')); await s.write('A', record);
    await s.signOut('A'); await expect(s.write('A', record)).rejects.toThrow('Sign in again');
    expect(await s.rooms('A')).toEqual([]);
    await s.signIn(person('A')); expect(await s.rooms('A')).toEqual([{ room: 'room', relay: record.relay, key: record.key, member: 'member', name: 'Project' }]);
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
});
