import { it, expect, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { BrowserStore } from './store';
import { createGuestBridge } from './tauri';
it('returns shared UI command shapes and hides rooms after an account switch', async () => {
  const store = await BrowserStore.open(new IDBFactory()); let sub = 'A';
  await store.signIn({ sub, name: sub, signedIn: true });
  await store.write(sub, { room: 'r', relay: 'https://yoke.is', key: 'key', name: 'A', member: 'm', events: { e1: { text: 'A private' } } });
  const socket = { close: () => {} } as WebSocket;
  const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket: () => socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
  await bridge.invoke('guest_open', { room: 'r' });
  expect(await bridge.invoke('app_mode')).toMatchObject({ mode: 'guest', room: { room: 'r' } });
  expect(await bridge.invoke('chat_poll')).toMatchObject({ events: [{ text: 'A private' }], full: true, errors: [], cursor: null });
  expect(await bridge.invoke('stop_state')).toMatchObject({ stopped: false, running: [] });
  sub = 'B';
  expect(await bridge.invoke('guest_view')).toBeNull(); expect(await bridge.invoke('chat_history')).toEqual([]); expect(await bridge.invoke('list_projects')).toEqual([]);
  await expect(bridge.invoke('kitchen_hire')).rejects.toMatchObject({ kind: 'not_in_browser' }); bridge.dispose();
});

it('stores the named agent with a browser message queued for reconnect', async () => {
  const store = await BrowserStore.open(new IDBFactory());
  const sub = 'A', room = 'r';
  await store.signIn({ sub, name: sub, signedIn: true });
  await store.write(sub, { room, relay: 'https://yoke.is', key: 'key', name: 'A', member: 'm', admitted: true, access: 'collaborator' });
  const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket: () => ({ close: () => {} }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
  try {
    await bridge.invoke('guest_open', { room });
    await bridge.invoke('chat_send', { text: '@app review the chart', cook: 'app' });
    expect((await store.rooms(sub))[0].outbox).toMatchObject([{ text: '@app review the chart', cook: 'app' }]);
  } finally { bridge.dispose(); }
});

for (const alreadyOpen of [false, true]) it(`opens a stored room from a used invite without redeem (already open: ${alreadyOpen})`, async () => {
  const { encode } = await import('./seal');
  const store = await BrowserStore.open(new IDBFactory()); const sub = 'A';
  await store.signIn({ sub, name: sub, signedIn: true });
  const id = 'a'.repeat(32), key = encode(new Uint8Array(32));
  const saved = { room: id, relay: 'https://yoke.is', key, name: 'A', member: 'member', last_seq: 42, events: { e1: { text: 'saved chat' } }, beads: { beads: [{ id: 'card' }] }, outbox: [{ id: 'queued', text: 'unsent', at: 1 }] };
  await store.write(sub, saved); let closes = 0, calls = 0;
  const bridge = createGuestBridge(store, { fetch: (async () => {
    calls++; expect(await store.rooms(sub)).toEqual([saved]);
    return new Response(JSON.stringify({ error: 'invite_used_or_unknown' }), { status: 403 });
  }) as typeof fetch, token: async () => 'test', socket: () => ({ close: () => { closes++; } }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
  try {
    if (alreadyOpen) await bridge.invoke('guest_open', { room: id });
    await expect(bridge.invoke('guest_join', { link: `https://yoke.is/join/${id}#k=${key}&i=used`, name: 'A' })).resolves.toMatchObject({ room: id, member: 'member' });
    expect(calls).toBe(0); expect(closes).toBe(0); expect(await store.rooms(sub)).toEqual([saved]);
    expect(await bridge.invoke('guest_view')).toMatchObject({ room: id, member: 'member', last_seq: 42 });
  } finally { bridge.dispose(); }
});

it('keeps an unanswered host-project turn visible through every shared thread read', async () => {
  const { turns } = await import('../thread');
  const store = await BrowserStore.open(new IDBFactory()); const sub = 'A', room = 'browser-room';
  await store.signIn({ sub, name: sub, signedIn: true });
  const sent = { type: 'sent' as const, id: 'unanswered', at: 1, text: 'Please investigate', to: 'host-project-id', label: 'Concierge' };
  await store.write(sub, { room, relay: 'https://yoke.is', key: 'key', member: 'm', name: 'A', events: { e1: sent } });
  const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket: () => ({ close: () => {} }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
  try {
    await bridge.invoke('guest_open', { room });
    const visible = (events: Parameters<typeof turns>[0]) => turns(events).filter(t => t.to === room);
    expect(visible([sent])).toHaveLength(0);
    expect(visible(await bridge.invoke('chat_history'))).toMatchObject([{ id: 'unanswered', text: 'Please investigate' }]);
    for (const command of ['chat_poll', 'chat_outbox']) {
      const snapshot = await bridge.invoke<{ events: Parameters<typeof turns>[0] }>(command);
      expect(visible(snapshot.events)).toMatchObject([{ id: 'unanswered', text: 'Please investigate' }]);
    }
    expect((await store.rooms(sub))[0].events).toEqual({ e1: sent });
  } finally { bridge.dispose(); }
});

it("puts the host's messages under the name they share now, and shows it with their photo", async () => {
  const store = await BrowserStore.open(new IDBFactory()); const sub = 'A', room = 'r';
  await store.signIn({ sub, name: sub, signedIn: true });
  const said = (id: string, author: object) => ({ type: 'sent', id, at: 1, text: 'hi', to: 'P', label: 'Yoke', author });
  const events = { e1: said('a', { name: 'Dan Rodio', role: 'host' }), e2: said('b', { id: 'm2', name: 'Kim', role: 'guest' }) };
  const host = { name: 'DROdio', photo: 'https://img.clerk.com/dan' };
  for (const [agents, shown, name] of [[{ agents: [] }, null, 'Dan Rodio'], [{ agents: [], host }, host, 'DROdio']] as const) {
    await store.write(sub, { room, relay: 'https://yoke.is', key: 'key', member: 'm', name: 'A', events, agents });
    const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket: () => ({ close: () => {} }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
    try {
      expect(await bridge.invoke('guest_open', { room })).toMatchObject({ host: shown });
      expect(await bridge.invoke('chat_history')).toMatchObject([{ to: room, author: { name, role: 'host' } }, { to: room, author: { name: 'Kim' } }]);
    } finally { bridge.dispose(); }
  }
});

it('a reopened reusable link keeps the saved room instead of re-redeeming', async () => {
  const { encode } = await import('./seal');
  const store = await BrowserStore.open(new IDBFactory()); const sub = 'A', room = 'b'.repeat(32), key = encode(new Uint8Array(32));
  await store.signIn({ sub, name: sub, signedIn: true });
  const saved = { room, relay: 'https://yoke.is', key, name: 'A', member: 'm', last_seq: 9, events: { e1: { text: 'saved' } }, outbox: [{ id: 'queued', text: 'unsent', at: 1 }] };
  await store.write(sub, saved);
  const bridge = createGuestBridge(store, { fetch: (async () => new Response(JSON.stringify({ member: 'm', name: 'Alice', role: 'viewer', admitted: true }), { status: 201 })) as typeof fetch, token: async () => 'test', socket: () => ({ close: () => {} }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
  try {
    await bridge.invoke('guest_join', { link: `https://yoke.is/join/${room}#k=${key}&i=reusable`, name: 'A' });
    expect((await store.rooms(sub))[0]).toEqual(saved);
  } finally { bridge.dispose(); }
});

it('connects a stored pending invite before redeeming when the link is reopened', async () => {
  const { encode } = await import('./seal');
  const store = await BrowserStore.open(new IDBFactory()); const sub = 'A', room = 'd'.repeat(32), key = encode(new Uint8Array(32));
  await store.signIn({ sub, name: sub, signedIn: true });
  const pending = { room, relay: 'https://yoke.is', key, name: 'A', secret: 'spent-invite' }; await store.write(sub, pending);
  let redeems = 0, sockets = 0;
  const bridge = createGuestBridge(store, { fetch: (async () => { redeems++; throw new Error('must recover first'); }) as typeof fetch, token: async () => 'test', socket: () => { sockets++; return { close: () => {} } as WebSocket; }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
  try {
    await bridge.invoke('guest_join', { link: `https://yoke.is/join/${room}#k=${key}&i=spent-invite`, name: 'new display name' });
    expect(sockets).toBe(1); expect(redeems).toBe(0); expect(await store.rooms(sub)).toEqual([pending]);
  } finally { bridge.dispose(); }
});

it('gives the changes the host sent only while the person is at the tab, which has no banners', async () => {
  const store = await BrowserStore.open(new IDBFactory()); const sub = 'A';
  await store.signIn({ sub, name: sub, signedIn: true });
  const changes = [{ at: 5, id: 't', title: 'Ship it', to: 'done', tell: { m: 'accountable' } }];
  await store.write(sub, { room: 'r', relay: 'https://yoke.is', key: 'key', name: 'A', member: 'm', beads: { beads: [], changes } });
  const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket: () => ({ close: () => {} }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
  let here = false;
  vi.stubGlobal('document', { hasFocus: () => here });
  try {
    expect(await bridge.invoke('room_task_changes', { id: 'r' })).toBeNull();
    expect(await bridge.invoke('room_task_changes', { id: 'r', first: true })).toBeNull();
    await bridge.invoke('guest_open', { room: 'r' });
    expect(await bridge.invoke('room_task_changes', { id: 'r', first: false })).toBeNull();
    // A first look shows nothing: it only notes where to start.
    expect(await bridge.invoke('room_task_changes', { id: 'r', first: true })).toEqual(changes);
    here = true;
    expect(await bridge.invoke('room_task_changes', { id: 'r' })).toEqual(changes);
  } finally { vi.unstubAllGlobals(); bridge.dispose(); }
});

it.each([false, true])('leaves a stored browser room when admitted is %s', async (admitted) => {
  const store = await BrowserStore.open(new IDBFactory());
  const sub = 'A', room = 'a'.repeat(32), relay = 'https://yoke.is';
  await store.signIn({ sub, name: sub, signedIn: true });
  await store.write(sub, { room, relay, key: 'key', name: 'A', member: 'm', admitted });
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('offline'));
  const token = vi.fn(async () => 'test');
  const bridge = createGuestBridge(store, { fetch, token, socket: () => ({ close: () => {} }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, relay, [relay]);
  try {
    await bridge.invoke('guest_open', { room });
    token.mockClear();
    await bridge.invoke('guest_leave');
    expect(await store.rooms(sub)).toEqual([]);
    if (admitted) expect(token).not.toHaveBeenCalled();
    else await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith(`${relay}/api/rooms/${room}/leave`, { method: 'POST', headers: { authorization: 'Bearer test' }, keepalive: true }));
  } finally { bridge.dispose(); }
});
