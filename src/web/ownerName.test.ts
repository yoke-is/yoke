import { expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { BrowserStore } from './store';
import { createGuestBridge } from './tauri';
import { encode, seal } from './seal';

const room = 'a'.repeat(32), relay = 'https://yoke.is', key = new Uint8Array(32).fill(7);

/** A browser with a project joined on someone's Mac. `listed`: the owner's name in the server's list. */
async function browser(listed: string, wait: () => Promise<void> = async () => {}) {
  const store = await BrowserStore.open(new IDBFactory());
  await store.signIn({ sub: 'ann', name: 'Ann', signedIn: true });
  let projects: object[] = [];
  const listing = () => ({ project: room, name: 'Arcanist', role: 'owner', admitted: true, host: listed, onServer: false });
  const asked = vi.fn();
  const net = (async (url: string) => {
    if (String(url).endsWith('/redeem')) {
      projects = [listing()];
      return Response.json({ member: 'me', name: 'Ann', role: 'owner', admitted: true }, { status: 201 });
    }
    asked();
    if (projects.length) await wait();
    return Response.json({ projects, invites: [] });
  }) as unknown as typeof fetch;
  const sockets: WebSocket[] = [];
  const socket = () => { const s = { send: () => {}, close: () => {}, readyState: 1 } as unknown as WebSocket; sockets.push(s); return s; };
  const bridge = createGuestBridge(store, { fetch: net, token: async () => 'test', socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 }, () => 'ann', relay, [relay]);
  const frame = (data: object) => sockets.at(-1)!.onmessage!({ data: JSON.stringify(data) } as MessageEvent);
  const link = `${relay}/join/${room}#k=${encode(key)}&i=${'s'.repeat(22)}&r=owner`;
  return { store, bridge, frame, link, asked, list: () => { projects = [listing()]; }, close: () => { bridge.dispose(); store.db.close(); } };
}
type Seen = { host: { name: string } | null };

it('names the owner of a project whose agents never came, from a list read after the join', async () => {
  const f = await browser('DROdio');
  try {
    // The window reads the list before the join, when the project isn't in it, and it still counts as fresh.
    await f.bridge.invoke('list_projects');
    const drawn = vi.fn();
    await f.bridge.listen('guest-changed', drawn);
    await f.bridge.invoke('guest_join', { link: f.link, name: 'Ann' });
    await vi.waitFor(async () => expect((await f.bridge.invoke<Seen>('guest_view')).host).toMatchObject({ name: 'DROdio', photo: null }));
    expect(drawn).toHaveBeenCalled();
    expect(await f.bridge.invoke('list_projects')).toMatchObject([{ id: room, kitchen: { host: "DROdio's Mac" } }]);
    expect((await f.bridge.invoke<{ rooms: Seen[] }>('app_mode')).rooms[0].host).toMatchObject({ name: 'DROdio', photo: null });
  } finally { f.close(); }
});

it('names the owner when a join left pending is opened again by its link', async () => {
  const f = await browser('DROdio');
  try {
    await f.store.write('ann', { room, relay, key: encode(key), name: 'Ann', member: 'me', admitted: true });
    // Read while the join was pending, the list doesn't have the project, and it still counts as fresh.
    await f.bridge.invoke('list_projects');
    f.list();
    await f.bridge.invoke('guest_join', { link: f.link, name: 'Ann' });
    await vi.waitFor(async () => expect((await f.bridge.invoke<Seen>('guest_view')).host).toMatchObject({ name: 'DROdio', photo: null }));
  } finally { f.close(); }
});

it('draws the name when the list comes too late to be waited for', async () => {
  let answer = () => {};
  const f = await browser('DROdio', () => new Promise<void>(r => { answer = r; }));
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await f.bridge.invoke('guest_join', { link: f.link, name: 'Ann' });
    await vi.waitFor(() => expect(f.asked).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(4_000);
    const drawn = vi.fn();
    await f.bridge.listen('guest-changed', drawn);
    expect((await f.bridge.invoke<Seen>('guest_view')).host).toBeNull();
    answer();
    await vi.waitFor(() => expect(drawn).toHaveBeenCalled());
    expect((await f.bridge.invoke<Seen>('guest_view')).host).toMatchObject({ name: 'DROdio', photo: null });
  } finally { vi.useRealTimers(); f.close(); }
});

it("takes the name the owner's Yoke shares over the listed one", async () => {
  const f = await browser('Listed Name');
  try {
    await f.bridge.invoke('guest_join', { link: f.link, name: 'Ann' });
    f.frame({ type: 'hello', host: 'h', member: 'me', admitted: true, access: 'owner' });
    f.frame({ type: 'agents', from: 'h', seq: 1, body: seal(key, 'host', 'agents', room, 'a1', new TextEncoder().encode(JSON.stringify({ host: { name: 'Shared Name' }, agents: [] }))) });
    await vi.waitFor(async () => expect((await f.bridge.invoke<Seen>('guest_view')).host?.name).toBe('Shared Name'));
  } finally { f.close(); }
});

it('gives no name when the server has none, and keeps the plain words', async () => {
  const f = await browser('');
  try {
    await f.bridge.invoke('guest_join', { link: f.link, name: 'Ann' });
    await vi.waitFor(() => expect(f.asked).toHaveBeenCalled());
    expect((await f.bridge.invoke<Seen>('guest_view')).host).toBeNull();
    expect(await f.bridge.invoke('list_projects')).toMatchObject([{ kitchen: { host: "the owner's Mac" } }]);
  } finally { f.close(); }
});

it("lists the owner once among the people, by the listed name, when their agents never came", async () => {
  const f = await browser('DROdio');
  try {
    await f.bridge.invoke('guest_join', { link: f.link, name: 'Ann' });
    f.frame({ type: 'hello', host: 'h', member: 'me', admitted: true, access: 'owner' });
    f.frame({ type: 'beads', from: 'h', seq: 1, body: seal(key, 'host', 'beads', room, 'b1', new TextEncoder().encode(JSON.stringify({ beads: [], omitted: 0, accountable: { host: 'Dana Mac', people: ['Dana Mac', 'Kim'], choices: ['Dana Mac', { id: 'm1', name: 'Kim' }], chosen: {} } }))) });
    await vi.waitFor(async () => expect(await f.bridge.invoke('guest_view')).toMatchObject({ host: { name: 'DROdio' }, people: [{ id: 'm1', name: 'Kim' }] }));
  } finally { f.close(); }
});
