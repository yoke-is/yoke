// What the web app's commands read from the browser's storage, and what other tabs change there.
import { describe, it, expect, vi } from 'vitest';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { BrowserStore } from './store';
import { createGuestBridge } from './tauri';
import { encode } from './seal';

/** No test here reaches the real server: opening a project asks it for the project list. */
const fetch = (async () => { throw new Error('offline'); }) as typeof globalThis.fetch;

describe('a refresh and the browser storage', () => {
  const relay = 'https://yoke.is', person = 'A', here = 'a'.repeat(32), other = 'b'.repeat(32);
  const picture = `![shot](data:image/png;base64,${'A'.repeat(1000)})`;
  const saved = (room: string) => ({ room, relay, key: encode(new Uint8Array(32).fill(7)), name: 'A', member: 'me', join_id: `join-${room}`,
    projectName: room, beads: { beads: [] }, agents: { chief: '' }, events: { e1: { type: 'bot', id: 'm1', alias: 'app', role: 'bot', text: picture } } });
  /** This tab with one of two saved projects open, its other tab's store, and the leaves it hears of. */
  async function open() {
    const disk = new IDBFactory(), store = await BrowserStore.open(disk), there = await BrowserStore.open(disk);
    await store.signIn({ sub: person, name: 'A', signedIn: true });
    await store.write(person, saved(here)); await store.write(person, saved(other));
    const channel = { onmessage: null, postMessage: vi.fn(), close: () => {} } as unknown as BroadcastChannel;
    const socket = { send: vi.fn(), close: vi.fn(), readyState: 1 } as unknown as WebSocket;
    const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket: () => socket, persist: async () => {},
      changed: () => {}, stale: () => {}, now: () => 1000 }, () => person, relay, [relay], channel);
    await bridge.invoke('guest_open', { room: here });
    const forgotten = vi.fn(); await bridge.listen('guest-forgotten', forgotten);
    const said = async (id: string) => (await bridge.invoke<any[]>('chat_history', { id })).map(e => e.text);
    const refresh = async () => { for (const [cmd, id] of [['guest_view'], ['list_projects'], ['chat_poll', here], ['beads_list', here], ['kitchen_status', here], ['chat_history', other], ['beads_list', other]]) await bridge.invoke(cmd!, id ? { id } : {}); };
    /** A tab opened before stores kept anything leaves the open project and joins it again, leaving no mark. */
    const oldTabRejoins = () => new Promise<void>(resolve => {
      const tx = there.db.transaction('rooms', 'readwrite'); tx.oncomplete = () => resolve();
      tx.objectStore('rooms').put({ ...saved(here), join_id: 'again' });
    });
    return { bridge, there, channel, forgotten, said, refresh, oldTabRejoins };
  }

  it('reads no saved project while nothing is new, and shows what another tab changed', async () => {
    const f = await open();
    try {
      await f.refresh();
      const spies = (['get', 'getAll'] as const).map(name => vi.spyOn(IDBObjectStore.prototype, name));
      const whole = () => spies.flatMap(spy => spy.mock.contexts).filter(at => (at as IDBObjectStore).name === 'rooms').length;
      try {
        await f.refresh(); await f.refresh();
        expect(spies[0]).toHaveBeenCalled(); expect(whole()).toBe(0);
      } finally { for (const spy of spies) spy.mockRestore(); }
      await f.there.updateRoom(person, saved(other), record => { record.events!.e2 = { type: 'bot', id: 'm2', alias: 'app', role: 'bot', text: 'from the other tab' }; });
      expect((await f.said(other))[1]).toBe('from the other tab');
    } finally { f.bridge.dispose(); }
  });
  it.each([
    ['on coming back to this tab', async (f: Awaited<ReturnType<typeof open>>) => f.bridge.check()],
    ['on hearing of the leave', async (f: Awaited<ReturnType<typeof open>>) => { f.channel.onmessage!({ data: { room: here, join_id: `join-${here}` } } as MessageEvent); }],
  ])('lets go of a project an older tab left and joined again, %s', async (_when, hear) => {
    const f = await open();
    try {
      await f.refresh(); await f.oldTabRejoins(); await hear(f);
      await vi.waitFor(() => expect(f.forgotten).toHaveBeenCalledWith({ payload: { room: here } }));
    } finally { f.bridge.dispose(); }
  });
});
