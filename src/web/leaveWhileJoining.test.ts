// Leave pressed while a request to join is still out. The stand-in relay keeps the rules of `redeem`,
// `leave` and `leaveRefused` in relay/src/room.ts: a join looks the person up first, so a leave sent
// after it can be taken before it.
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encode } from './seal';
import { BrowserStore } from './store';
import { createGuestBridge } from './tauri';

const relay = 'https://yoke.is', room = 'a'.repeat(32), sub = 'sam';
const link = `${relay}/join/${room}#k=${encode(new Uint8Array(32).fill(9))}&i=invite`;
const STILL_OUT = 'Yoke is still waiting to hear if you joined this project. Try leaving again in a moment.';

class Relay {
  /** The person's membership here, or null when they aren't on the project's list. */
  listed: { membership: string; admitted: boolean } | null = null;
  token: Promise<string> = Promise.resolve('test');
  online = true; used = false; joins = 0; redeems = 0; leaves: unknown[] = [];
  /** What the lookup that a join starts with waits for, and whether its answer gets back. */
  lookup: Promise<void> = Promise.resolve(); answerLost = false;
  /** Whether a leave is refused by a server that is down. */
  failing = false; beforeLeave: () => Promise<unknown> = async () => {};
  fetch = (async (url: string, init: RequestInit) => {
    if (!this.online) throw new Error('offline');
    if (String(url).endsWith('/leave')) {
      const { membership } = JSON.parse(String(init.body));
      this.leaves.push(membership); await this.beforeLeave();
      if (this.failing) return Response.json({ error: 'internal' }, { status: 500 });
      if (membership !== undefined && this.listed && membership !== this.listed.membership) return Response.json({ error: 'joined_again', membership: this.listed.membership }, { status: 409 });
      if (!this.listed?.admitted) this.listed = null;
      return new Response(null, { status: 204 });
    }
    if (!String(url).endsWith('/redeem')) throw new Error('offline');
    this.redeems++;
    const lost = this.answerLost, landed = this.lookup.then(() => {
      if (this.used) return Response.json({ error: 'invite_used_or_unknown' }, { status: 403 });
      this.used = true;
      this.listed = { membership: `join-${++this.joins}`, admitted: false };
      return Response.json({ member: sub, name: 'Sam', role: 'collaborator', ...this.listed }, { status: 201 });
    });
    if (lost) throw new Error('connection reset');
    return landed;
  }) as unknown as typeof fetch;
  socket = () => {
    const ws = { readyState: 1, close: () => {}, send: (text: string) => {
      if (JSON.parse(text).type !== 'auth') return;
      queueMicrotask(() => this.listed
        ? ws.onmessage?.({ data: JSON.stringify({ type: 'hello', host: 'host', member: sub, admitted: this.listed.admitted, access: 'collaborator' }) } as MessageEvent)
        : ws.onclose?.({ code: 4003, reason: '' } as CloseEvent));
    } } as unknown as WebSocket;
    queueMicrotask(() => ws.onopen?.({} as Event));
    return ws;
  };
}

const closing: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); for (const close of closing.splice(0)) close(); });

/** A browser whose first request to join is out at the relay, and the project open in a tab. */
async function asking(setUp: (server: Relay) => void = () => {}) {
  const server = new Relay(), disk = new IDBFactory(), clock = { now: 1_000_000 };
  const store = await BrowserStore.open(disk);
  await store.signIn({ sub, name: 'Sam', signedIn: true });
  const tab = async (mine?: BrowserStore) => {
    mine ??= await BrowserStore.open(disk);
    const bridge = createGuestBridge(mine, { fetch: server.fetch, token: () => server.token, socket: server.socket as never, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => clock.now }, () => sub, relay, [relay]);
    closing.push(() => { bridge.dispose(); });
    return bridge;
  };
  const saved = async () => (await store.rooms(sub, true))[0];
  // The first try never got there, so the project is saved and open when the next one goes out.
  const firstStore = await BrowserStore.open(disk), first = await tab(firstStore);
  const closeFirst = () => { first.dispose(); firstStore.db.close(); };
  server.online = false;
  await first.invoke('guest_join', { link, name: 'Sam' }).catch(() => {});
  clock.now += 60_000; server.online = true;
  let land!: () => void;
  server.lookup = new Promise(r => { land = r; });
  setUp(server);
  void first.invoke('guest_join', { link, name: 'Sam' }).catch(() => {});
  await vi.waitFor(() => expect(server.redeems).toBe(1));
  const settled = () => new Promise(r => setTimeout(r, 30));
  const leave = (bridge: Awaited<ReturnType<typeof tab>>) => bridge.invoke('guest_leave', { id: room }).then(() => 'left', e => (e as Error).message);
  return { server, store, clock, saved, tab, first, closeFirst, land, settled, leave };
}

describe('Leave while a request to join is out', () => {
  it('waits for the answer, then takes the person off the list too', async () => {
    const f = await asking();
    const leaving = f.leave(f.first);
    await f.settled();
    expect(f.server.leaves).toEqual([]);
    f.land();
    expect(await leaving).toBe('left');
    await f.settled();
    expect(f.server.listed).toBeNull();
    expect(f.server.leaves).toEqual(['join-1']);
    expect(await f.saved()).toBeUndefined();
  });

  it('says it is still waiting when no answer comes, and keeps the project until one does', async () => {
    const f = await asking();
    expect(await f.leave(f.first)).toBe(STILL_OUT);
    expect(await f.saved()).toMatchObject({ room });
    expect(f.server.leaves).toEqual([]);
    f.land();
    await vi.waitFor(async () => expect(await f.saved()).toMatchObject({ member: sub }));
    expect(await f.leave(f.first)).toBe('left');
    expect(f.server.listed).toBeNull();
    expect(await f.saved()).toBeUndefined();
  });

  it.each(['is open', 'has closed'])('knows of a request from another tab that %s', async (how) => {
    const f = await asking();
    const other = await f.tab();
    await other.recoverPending();
    await vi.waitFor(() => expect(f.server.redeems).toBe(2));
    if (how === 'has closed') f.closeFirst();
    expect(await f.leave(other)).toBe(STILL_OUT);
    f.land();
    await vi.waitFor(async () => expect(await f.saved()).toMatchObject({ member: sub }), 5_000);
    await f.settled();
    // Nobody is left to hear the answer to a closed tab's request.
    if (how === 'has closed') { expect(await f.leave(other)).toBe(STILL_OUT); f.clock.now += 31_000; }
    expect(await f.leave(other)).toBe('left');
    expect(f.server.listed).toBeNull();
    expect(await f.saved()).toBeUndefined();
  }, 20_000);

  it('keeps the project when a new request goes out while the leave is on its way', async () => {
    const f = await asking(server => { server.answerLost = true; });
    f.land(); await f.settled();
    f.clock.now += 31_000;
    const row = (await f.saved())!;
    f.server.beforeLeave = () => f.store.updateRoom(sub, row, r => { r.out = { another: f.clock.now }; });
    expect(await f.leave(f.first)).toBe(STILL_OUT);
    expect(await f.saved()).toMatchObject({ room });
  });

  it('counts a request whose answer was lost as out until the relay must be done with it', async () => {
    const f = await asking(server => { server.answerLost = true; });
    await f.settled();
    expect(await f.leave(f.first)).toBe(STILL_OUT);
    f.land(); await f.settled();
    expect(f.server.listed).not.toBeNull();
    f.clock.now += 31_000;
    expect(await f.leave(f.first)).toBe('left');
    expect(f.server.listed).toBeNull();
    expect(await f.saved()).toBeUndefined();
  });

  it.each(['the relay is offline', 'the relay is failing', 'sign-in is unavailable'])('keeps the project when the answer was lost and %s', async (how) => {
    const f = await asking(server => { server.answerLost = true; });
    f.land(); await f.settled();
    f.clock.now += 31_000;
    if (how === 'the relay is offline') f.server.online = false;
    else if (how === 'the relay is failing') f.server.failing = true;
    else f.server.token = new Promise(() => {});
    expect(await f.leave(f.first)).toBe(STILL_OUT);
    expect(await f.saved()).toMatchObject({ room });
    f.server.online = true; f.server.failing = false; f.server.token = Promise.resolve('test');
    expect(await f.leave(f.first)).toBe('left');
    expect(f.server.listed).toBeNull();
    expect(await f.saved()).toBeUndefined();
  });
});
