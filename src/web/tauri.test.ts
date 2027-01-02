import { describe, it, expect, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { BrowserStore } from './store';
import { createGuestBridge } from './tauri';
import { encode, open, parseKey, seal } from './seal';

/** No test here reaches the real server: opening a project asks it for the project list. */
const fetch = (async () => { throw new Error('offline'); }) as typeof globalThis.fetch;

async function rosterBridge(access: string, admitted: boolean, send = vi.fn()) {
  const room = 'a'.repeat(32), relay = 'https://yoke.is', person = 'owner';
  const key = new Uint8Array(32).fill(7), host = 'fixture-host';
  const store = await BrowserStore.open(new IDBFactory());
  await store.signIn({ sub: person, name: 'Owner', signedIn: true });
  await store.write(person, { room, relay, key: encode(key), name: 'Owner', member: 'me' });
  const socket = { send, close: vi.fn(), readyState: 1 } as unknown as WebSocket;
  const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket: () => socket,
    persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 }, () => person, relay, [relay]);
  await bridge.invoke('guest_open', { room });
  const frame = (data: object) => socket.onmessage!({ data: JSON.stringify(data) } as MessageEvent);
  frame({ type: 'hello', host, member: 'me', admitted, access });
  await vi.waitFor(async () => expect(await bridge.invoke('guest_view')).toMatchObject({ admitted, access }));
  // Once let in, the guest's first frame tells the host it came; the tests count what follows.
  if (admitted) await vi.waitFor(() => expect(send.mock.calls.map(([t]) => JSON.parse(t).type)).toEqual(['presence']));
  send.mockClear();
  return { bridge, store, person, room, key, host, frame, send };
}

it('lists an admitted browser Owner’s roster through the host’s sealed reply', async () => {
  const f = await rosterBridge('owner', true);
  const members = [
    { id: 'guest-1', name: 'Margo', admitted: true, role: 'viewer' },
    { id: 'guest-2', name: 'Lena', admitted: true, role: 'lead' },
    { id: 'guest-3', name: 'Omar', admitted: true, role: 'owner' },
    { id: 'guest-4', name: 'Cleo', admitted: false, role: 'collaborator' },
    { id: 'guest-5', name: 'Nico', admitted: true },
  ];
  let replyKey: string | undefined;
  f.send.mockImplementation(text => {
    const sent = JSON.parse(text);
    expect(sent).toMatchObject({ v: 1, type: 'send' });
    const { id, plain } = open(f.key, 'guest', 'send', f.room, sent.body);
    const request = JSON.parse(new TextDecoder().decode(plain));
    expect(request.ask).toEqual({ do: 'members' });
    expect(request.reply).not.toBe(encode(f.key));
    const privateKey = parseKey(request.reply);
    expect(privateKey).not.toBeNull();
    replyKey = request.reply;
    const bytes = (data: unknown) => new TextEncoder().encode(JSON.stringify(data));
    const reply = seal(privateKey!, 'host', 'answer', f.room, id, bytes({ members }));
    f.frame({ type: 'ack', from: f.host, seq: 1, body: seal(f.key, 'host', 'ack', f.room, id,
      bytes({ id, ack: { status: 'answered', reply } })) });
  });
  try {
    await expect(f.bridge.invoke('guest_members', { id: f.room, act: 'list' })).resolves.toEqual(members);
    expect(f.send).toHaveBeenCalledOnce();
    expect(JSON.stringify(await f.store.rooms(f.person))).not.toContain(replyKey!);
    expect((await f.store.rooms(f.person))[0].outbox).toBeUndefined();
    await expect(f.bridge.invoke('guest_members', { id: f.room, act: 'remove', member: 'guest-1' })).rejects.toMatchObject({ kind: 'not_in_browser' });
    expect(f.send).toHaveBeenCalledOnce();
  } finally { f.bridge.dispose(); f.store.db.close(); }
});

it('joins and leaves a public channel in the browser through the host’s sealed answer', async () => {
  const f = await rosterBridge('collaborator', true);
  const bytes = (data: unknown) => new TextEncoder().encode(JSON.stringify(data));
  let seq = 1;
  f.frame({ type: 'dm', from: f.host, seq: seq++, body: seal(f.key, 'host', 'dm', f.room, 'dk-1', bytes({ kind: 'channels', from: f.host, to: 'me', keys: {},
    shared: { channels: [{ id: 'c-eng', name: 'engineering', at: 1, joined: [] }], names: {}, placed: {} } })) });
  const joined = async () => (await f.bridge.invoke<any>('guest_view')).channels?.channels[1]?.joined;
  await vi.waitFor(async () => expect(await joined()).toEqual([]));
  const asked: unknown[] = [];
  let ack = (channel: string, done: boolean): unknown => ({ channel: { channel, joined: done } });
  f.send.mockImplementation(text => {
    const { id, plain } = open(f.key, 'guest', 'send', f.room, JSON.parse(text).body);
    const request = JSON.parse(new TextDecoder().decode(plain));
    asked.push(request.ask);
    const reply = seal(parseKey(request.reply)!, 'host', 'answer', f.room, id, bytes(ack(request.ask.channel, request.ask.do === 'join_channel')));
    f.frame({ type: 'ack', from: f.host, seq: seq++, body: seal(f.key, 'host', 'ack', f.room, id, bytes({ id, ack: { status: 'answered', reply } })) });
  });
  const change = (join: boolean) => f.bridge.invoke('guest_channel_join', { id: f.room, channel: 'c-eng', join });
  try {
    await change(true);
    expect(await joined()).toEqual(['me']);
    await change(false);
    expect(await joined()).toEqual([]);
    expect(asked).toEqual([{ do: 'join_channel', channel: 'c-eng' }, { do: 'leave_channel', channel: 'c-eng' }]);
    f.frame({ type: 'hello', host: f.host, member: 'me', admitted: true, access: 'viewer' });
    await vi.waitFor(async () => expect(await f.bridge.invoke('guest_view')).toMatchObject({ access: 'viewer' }));
    // The relay refuses a Viewer's `send`: theirs goes as a Library ask does (library.test.ts).
    void change(true).catch(() => {});
    await new Promise(r => setTimeout(r, 20));
    expect(asked).toHaveLength(2);
    f.frame({ type: 'hello', host: f.host, member: 'me', admitted: true, access: 'collaborator' });
    await vi.waitFor(async () => expect(await f.bridge.invoke('guest_view')).toMatchObject({ access: 'collaborator' }));
    // An answer about another channel changes nothing.
    ack = () => ({ channel: { channel: 'c-other', joined: true } });
    await expect(change(true)).rejects.toThrow('something else');
    expect(await joined()).toEqual([]);
  } finally { f.bridge.dispose(); f.store.db.close(); }
});

it.each([['before', false], ['while', true]])('joins a channel when another tab stored the host’s answer %s this tab took it', async (_when, during) => {
  const f = await rosterBridge('collaborator', true);
  const bytes = (data: unknown) => new TextEncoder().encode(JSON.stringify(data));
  const stored = () => f.store.rooms(f.person).then(([saved]) => f.store.updateRoom(f.person, saved, record => { record.last_seq = 5; }));
  f.send.mockImplementation(async text => {
    const { id, plain } = open(f.key, 'guest', 'send', f.room, JSON.parse(text).body);
    const { ask, reply } = JSON.parse(new TextDecoder().decode(plain));
    const answer = seal(parseKey(reply)!, 'host', 'answer', f.room, id, bytes({ channel: { channel: ask.channel, joined: true } }));
    await stored();
    // This tab has read the other's row before the frame comes, or reads it only as it saves the frame.
    if (!during) f.frame({ type: 'hello', host: f.host, member: 'me', admitted: true, access: 'collaborator' });
    f.frame({ type: 'ack', from: f.host, seq: 5, body: seal(f.key, 'host', 'ack', f.room, id, bytes({ id, ack: { status: 'answered', reply: answer } })) });
  });
  try {
    await expect(f.bridge.invoke('guest_channel_join', { id: f.room, channel: 'c-eng', join: true })).resolves.toBeNull();
  } finally { f.bridge.dispose(); f.store.db.close(); }
});

it.each([
  ['owner', 'guest_members', { act: 'list' }, 'before an Admin can do this.'],
  ['collaborator', 'guest_channel_join', { channel: 'c-eng', join: true }, 'before you can join or leave a channel.'],
])('says what an outdated host needs updating for: %s, %s', async (access, command, args, said) => {
  const f = await rosterBridge(access, true);
  const bytes = (data: unknown) => new TextEncoder().encode(JSON.stringify(data));
  f.send.mockImplementation(text => {
    const { id } = open(f.key, 'guest', 'send', f.room, JSON.parse(text).body);
    f.frame({ type: 'ack', from: f.host, seq: 1, body: seal(f.key, 'host', 'ack', f.room, id, bytes({ id, ack: { status: 'refused', error: 'not a message: unknown field `ask`' } })) });
  });
  try {
    await expect(f.bridge.invoke(command, { id: f.room, ...args })).rejects.toThrow(`The owner's Yoke needs an update ${said}`);
  } finally { f.bridge.dispose(); f.store.db.close(); }
});

it('names the project’s people from its tasks, before and after the host’s own name comes with the agents', async () => {
  const f = await rosterBridge('owner', true);
  let seq = 0;
  const say = (type: string, body: unknown) => f.frame({ type, from: f.host, seq: ++seq,
    body: seal(f.key, 'host', type, f.room, `${type}${seq}`, new TextEncoder().encode(JSON.stringify(body))) });
  const people = async () => (await f.bridge.invoke<{ people?: string[]; host: unknown }>('guest_view')).people;
  const accountable = (choices?: unknown[]) => ({ beads: [], omitted: 0, accountable: { host: 'Dana Mac', people: ['Dana Mac', 'Kim'], choices, chosen: {} } });
  try {
    expect(await people()).toEqual([]);
    // The swarm isn't open: the tasks come and the agents never do.
    say('beads', accountable(['Dana Mac', { id: 'm1', name: 'Kim' }]));
    await vi.waitFor(async () => expect(await people()).toEqual(['Dana Mac', 'Kim']));
    // The host's profile name replaces their Mac's, so they are never two people.
    say('agents', { agents: [], host: { name: 'Dana' } });
    await vi.waitFor(async () => expect(await people()).toEqual(['Kim']));
    // Someone else with the Mac's name is still in the project.
    say('beads', accountable(['Dana Mac', { id: 'm2', name: 'Dana Mac' }, { id: 'm1', name: 'Kim' }]));
    await vi.waitFor(async () => expect(await people()).toEqual(['Dana Mac', 'Kim']));
    // In other letters too: the host's list of names merges the two.
    say('beads', accountable(['Dana Mac', { id: 'm2', name: 'dana mac' }]));
    await vi.waitFor(async () => expect(await people()).toEqual(['dana mac']));
    // This person's own new name isn't someone else.
    say('beads', accountable(['Dana Mac', { id: 'me', name: 'Owner Newname' }, { id: 'm1', name: 'Kim' }]));
    await vi.waitFor(async () => expect(await people()).toEqual(['Kim']));
    expect(await f.bridge.invoke('guest_view')).toMatchObject({ name: 'Owner Newname' });
    // Without a name there, the one they joined with stays.
    say('beads', accountable(['Dana Mac', { id: 'me', name: 'Someone with no name' }, { id: 'm3', name: 'Lee' }]));
    await vi.waitFor(async () => expect(await people()).toEqual(['Lee']));
    expect(await f.bridge.invoke('guest_view')).toMatchObject({ name: 'Owner' });
    // A Yoke from before the choices sends names alone.
    say('beads', accountable());
    await vi.waitFor(async () => expect(await people()).toEqual(['Kim']));
    say('beads', accountable([null, 7, {}, { id: 'm1' }] as unknown[]));
    await vi.waitFor(async () => expect(await people()).toEqual([]));
    // An older one still sends no one with the tasks.
    say('beads', { beads: [], omitted: 0 });
    await vi.waitFor(async () => expect(await people()).toEqual([]));
  } finally { f.bridge.dispose(); f.store.db.close(); }
});

it('refuses a roster that names a role this browser doesn’t know', async () => {
  const f = await rosterBridge('owner', true);
  f.send.mockImplementation(text => {
    const { id, plain } = open(f.key, 'guest', 'send', f.room, JSON.parse(text).body);
    const bytes = (data: unknown) => new TextEncoder().encode(JSON.stringify(data));
    const members = [{ id: 'guest-1', name: 'Margo', admitted: true, role: 'admin' }];
    const reply = seal(parseKey(JSON.parse(new TextDecoder().decode(plain)).reply)!, 'host', 'answer', f.room, id, bytes({ members }));
    f.frame({ type: 'ack', from: f.host, seq: 1, body: seal(f.key, 'host', 'ack', f.room, id,
      bytes({ id, ack: { status: 'answered', reply } })) });
  });
  try {
    await expect(f.bridge.invoke('guest_members', { id: f.room, act: 'list' }))
      .rejects.toThrow("The owner's Yoke didn't send a readable member list. Try again.");
  } finally { f.bridge.dispose(); f.store.db.close(); }
});

it.each([['viewer', true], ['collaborator', true], ['owner', false]] as const)(
  'refuses a browser roster request from %s (admitted: %s)', async (access, admitted) => {
    const f = await rosterBridge(access, admitted);
    try {
      await expect(f.bridge.invoke('guest_members', { id: f.room, act: 'list' }))
        .rejects.toThrow(admitted ? 'Only an Admin' : 'Wait for the owner');
      expect(f.send).not.toHaveBeenCalled();
    } finally { f.bridge.dispose(); f.store.db.close(); }
  },
);

it('returns shared UI command shapes and hides rooms after an account switch', async () => {
  const store = await BrowserStore.open(new IDBFactory()); let sub = 'A';
  await store.signIn({ sub, name: sub, signedIn: true });
  await store.write(sub, { room: 'r', relay: 'https://yoke.is', key: 'key', name: 'A', member: 'm', events: { e1: { text: 'A private' } } });
  const socket = { close: () => {} } as WebSocket;
  const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket: () => socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
  await bridge.invoke('guest_open', { room: 'r' });
  expect(await bridge.invoke('app_mode')).toMatchObject({ mode: 'guest', rooms: [{ room: 'r' }] });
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

it("queues a message to an Owner's own agent for that agent, and none in the project's place", async () => {
  const store = await BrowserStore.open(new IDBFactory());
  const sub = 'A', room = 'r';
  await store.signIn({ sub, name: sub, signedIn: true });
  await store.write(sub, { room, relay: 'https://yoke.is', key: 'key', name: 'A', member: 'm', admitted: true, access: 'collaborator' });
  const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket: () => ({ close: () => {} }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
  try {
    await bridge.invoke('guest_open', { room });
    await bridge.invoke('owner_agent_ask', { id: room, member: 'm-dana', agent: 'finch', text: '@finch check the page' });
    const [kept] = (await store.rooms(sub))[0].outbox!;
    expect(kept).toMatchObject({ text: '@finch check the page', agent: { member: 'm-dana', name: 'finch' } });
    expect(kept.cook).toBeUndefined();
  } finally { bridge.dispose(); }
});

it('reads inactive rooms from storage and distinguishes unavailable activity from an empty snapshot', async () => {
  const store = await BrowserStore.open(new IDBFactory());
  const sub = 'A', relay = 'https://yoke.is';
  await store.signIn({ sub, name: sub, signedIn: true });
  const base = { relay, key: 'key', name: 'A', member: 'm', admitted: true, access: 'collaborator' };
  const inactive = { ...base, room: 'inactive', beads: { beads: [{ id: 'needs-you' }] }, agents: { agents: [{ name: 'Working' }] } };
  await store.write(sub, inactive);
  await store.write(sub, { ...base, room: 'empty', beads: { beads: [] }, agents: { agents: [] } });
  await store.write(sub, { ...base, room: 'unread' });
  await store.write(sub, { ...base, room: 'closed', agents: { agents: [], closed: true, owner_agents: [{ name: 'fern' }] } });
  const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket: () => ({ close: () => {} }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 }, () => sub, relay, [relay]);
  try {
    await bridge.invoke('guest_open', { room: 'empty' });
    expect(await bridge.invoke('beads_list', { id: inactive.room })).toEqual(inactive.beads.beads);
    expect(await bridge.invoke('has_beads', { id: inactive.room })).toBe(true);
    expect(await bridge.invoke('kitchen_status', { id: inactive.room })).toEqual(inactive.agents);
    expect(await bridge.invoke('beads_list', { id: 'empty' })).toEqual([]);
    expect(await bridge.invoke('kitchen_status', { id: 'empty' })).toEqual({ agents: [] });
    await expect(bridge.invoke('kitchen_status', { id: 'closed' })).resolves.toEqual({ kind: 'agents_closed', message: "This project's agents aren't running right now.", owner_agents: [{ name: 'fern' }] });
    for (const command of ['beads_list', 'has_beads', 'kitchen_status']) {
      await expect(bridge.invoke(command, { id: 'unread' })).rejects.toMatchObject({ kind: 'not_ready' });
    }
  } finally { bridge.dispose(); }
});

it('opens a saved room only after its invite has been redeemed', async () => {
  const store = await BrowserStore.open(new IDBFactory());
  const relay = 'https://yoke.is';
  const sub = 'A';
  await store.signIn({ sub, name: sub, signedIn: true });
  await store.write(sub, { room: 'pending', relay, key: 'key', name: sub, secret: 'pending-invite' });
  const socket = vi.fn();
  const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, relay, [relay]);
  try {
    await expect(bridge.invoke('guest_open', { room: 'pending' })).rejects.toThrow('This browser no longer has the key');
    expect(socket).not.toHaveBeenCalled();
    expect(await bridge.invoke('guest_view')).toBeNull();
  } finally {
    bridge.dispose();
    store.db.close();
  }
});

it('refuses a send or leave from the old project while a different room is opening', async () => {
  const store = await BrowserStore.open(new IDBFactory());
  const sub = 'A', relay = 'https://yoke.is';
  await store.signIn({ sub, name: sub, signedIn: true });
  for (const room of ['old', 'new']) await store.write(sub, { room, relay, key: 'key', name: 'A', member: 'm', admitted: true, access: 'collaborator' });
  let startOpen!: () => void, finishOpen!: (token: string) => void;
  const opening = new Promise<void>(resolve => { startOpen = resolve; });
  const gate = new Promise<string>(resolve => { finishOpen = resolve; });
  const token = vi.fn(async () => 'test').mockImplementationOnce(async () => 'test').mockImplementationOnce(() => { startOpen(); return gate; });
  const bridge = createGuestBridge(store, { fetch, token, socket: () => ({ close: () => {} }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, relay, [relay]);
  await bridge.invoke('guest_open', { room: 'old' });
  const switching = bridge.invoke('guest_open', { room: 'new' });
  try {
    await opening;
    await expect(bridge.invoke('chat_send', { id: 'old', text: 'old project message' })).rejects.toMatchObject({ kind: 'room_changed' });
    await expect(bridge.invoke('guest_leave', { id: 'old' })).rejects.toMatchObject({ kind: 'room_changed' });
    expect(await store.rooms(sub)).toMatchObject([{ room: 'new' }, { room: 'old' }]);
    expect((await store.rooms(sub)).every(record => !record.outbox?.length)).toBe(true);
  } finally {
    finishOpen('test');
    await switching;
    bridge.dispose();
    store.db.close();
  }
});

for (const alreadyOpen of [false, true]) it(`opens a stored room from a used invite without redeem (already open: ${alreadyOpen})`, async () => {
  const { encode } = await import('./seal');
  const store = await BrowserStore.open(new IDBFactory()); const sub = 'A';
  await store.signIn({ sub, name: sub, signedIn: true });
  const id = 'a'.repeat(32), key = encode(new Uint8Array(32));
  const saved = { room: id, relay: 'https://yoke.is', key, name: 'A', member: 'member', last_seq: 42, events: { e1: { text: 'saved chat' } }, beads: { beads: [{ id: 'card' }] }, outbox: [{ id: 'queued', text: 'unsent', at: 1 }] };
  await store.write(sub, saved); let closes = 0, calls = 0;
  const bridge = createGuestBridge(store, { fetch: (async (url: string) => {
    if (url.endsWith('/redeem')) calls++;
    expect(await store.rooms(sub)).toEqual([saved]);
    return new Response(JSON.stringify({ error: 'invite_used_or_unknown' }), { status: 403 });
  }) as unknown as typeof fetch, token: async () => 'test', socket: () => ({ close: () => { closes++; } }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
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
  const bridge = createGuestBridge(store, { fetch: (async (url: string) => { if (url.endsWith('/redeem')) redeems++; throw new Error('must recover first'); }) as unknown as typeof fetch, token: async () => 'test', socket: () => { sockets++; return { close: () => {} } as WebSocket; }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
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

it.each([false, true])('leaves a stored browser room and tells its relay, when admitted is %s', async (admitted) => {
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
    // Someone let in may be leaving a project that has moved to the server since: only the relay knows.
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith(`${relay}/api/rooms/${room}/leave`, { method: 'POST', headers: { authorization: 'Bearer test', 'content-type': 'application/json' }, body: '{}', keepalive: true, signal: expect.any(AbortSignal) }));
  } finally { bridge.dispose(); }
});

it('names a stored room join before its token waits, keeping a newer join for a second Leave', async () => {
  const store = await BrowserStore.open(new IDBFactory());
  const sub = 'A', room = 'a'.repeat(32), relay = 'https://yoke.is';
  await store.signIn({ sub, name: sub, signedIn: true });
  const original = { room, relay, key: 'key', name: 'A', member: 'm', membership: '1'.repeat(32), admitted: false };
  await store.write(sub, original);
  await store.signOut(sub);
  await store.signIn({ sub, name: sub, signedIn: true });
  expect((await store.rooms(sub))[0].membership).toBe(original.membership);
  let membership = original.membership;
  const bodies: any[] = [];
  const token = vi.fn(async () => 'test');
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)); bodies.push(body);
    return body.membership === membership ? new Response(null, { status: 204 }) : Response.json({ error: 'joined_again', membership }, { status: 409 });
  });
  const bridge = createGuestBridge(store, { fetch, token, socket: () => ({ close: () => {} }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, relay, [relay]);
  try {
    await bridge.invoke('guest_open', { room });
    let renew!: (value: string) => void, entered!: () => void;
    const started = new Promise<void>(r => { entered = r; });
    token.mockImplementationOnce(() => new Promise(r => { renew = r; entered(); }));
    const leaving = bridge.invoke('guest_leave', { id: room });
    const refused = expect(leaving).rejects.toMatchObject({ message: "You joined this project again, so Yoke didn't leave it." });
    await started;
    membership = '2'.repeat(32); renew('new-token'); await refused;
    expect(bodies[0]).toEqual({ membership: original.membership });
    expect((await store.rooms(sub))[0].room).toBe(room);
    expect(await bridge.invoke('guest_view')).toMatchObject({ room });
    await bridge.invoke('guest_leave', { id: room });
    expect(bodies[1]).toEqual({ membership });
    expect(await store.rooms(sub)).toEqual([]);
  } finally { bridge.dispose(); store.db.close(); }
});

it('a stored Leave keeps a refusal that arrives after the two-second token deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const store = await BrowserStore.open(new IDBFactory());
  await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const room = 'a'.repeat(32), relay = 'https://yoke.is', first = '1'.repeat(32), newer = '2'.repeat(32);
  await store.write('A', { room, relay, key: 'key', name: 'A', member: 'm', membership: first });
  let release!: (value: Response) => void, entered!: () => void;
  const sent = new Promise<void>(r => { entered = r; });
  const response = new Promise<Response>(r => { release = r; });
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async url => {
    if (String(url).endsWith('/leave')) { entered(); return response; }
    return Response.json({ projects: [], invites: [] });
  });
  const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket: () => ({ close() {} }) as WebSocket,
    persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => 'A', relay, [relay]);
  try {
    await bridge.invoke('guest_open', { room });
    const leaving = bridge.invoke('guest_leave', { id: room });
    const refused = expect(leaving).rejects.toMatchObject({ message: "You joined this project again, so Yoke didn't leave it." });
    await sent;
    await vi.advanceTimersByTimeAsync(2_100);
    expect((await store.rooms('A'))[0]?.room).toBe(room);
    release(Response.json({ error: 'joined_again', membership: newer }, { status: 409 }));
    await refused;
    expect((await store.rooms('A'))[0].membership).toBe(newer);
  } finally { release?.(new Response(null, { status: 204 })); bridge.dispose(); store.db.close(); vi.useRealTimers(); }
});

describe('the window reloads as soon as a leave returns', () => {
  /** A saved project someone is still waiting to be let in to, open, with its sign-in token held back. */
  async function waitingRoom() {
    const store = await BrowserStore.open(new IDBFactory());
    const sub = 'A', room = 'a'.repeat(32), relay = 'https://yoke.is';
    await store.signIn({ sub, name: sub, signedIn: true });
    await store.write(sub, { room, relay, key: 'key', name: 'A', member: 'm', admitted: false });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const token = vi.fn(async () => 'test');
    const bridge = createGuestBridge(store, { fetch, token, socket: () => ({ close: () => {} }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, relay, [relay]);
    await bridge.invoke('guest_open', { room });
    let renew!: (token: string) => void, ask!: () => void;
    const asked = new Promise<void>(resolve => { ask = resolve; });
    token.mockImplementation(() => new Promise(resolve => { renew = resolve; ask(); }));
    const left = vi.fn();
    const leaving = bridge.invoke('guest_leave').then(left);
    await asked;
    const told = () => fetch.mock.calls.filter(([url]) => url === `${relay}/api/rooms/${room}/leave`).length;
    return { store, sub, room, relay, renew: () => renew('new'), left, leaving, told, end: () => { bridge.dispose(); store.db.close(); } };
  }

  it('so a leave waits for a sign-in token that is being renewed, and the relay hears of it', async () => {
    const f = await waitingRoom();
    try {
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(f.left).not.toHaveBeenCalled();
      // Another project saved here is no newer join of this one.
      await f.store.write(f.sub, { room: 'b'.repeat(32), relay: f.relay, key: 'key', name: 'A', member: 'm', join_id: 'other' });
      f.renew();
      await f.leaving;
      expect(f.told()).toBe(1);
    } finally { f.end(); }
  });

  it.each(['is joining', 'has joined'])('but the relay hears of no leave once another tab %s the project again', async (how) => {
    const f = await waitingRoom();
    try {
      // That tab has discarded its old copy before it takes a new invite.
      const old = (await f.store.rooms(f.sub)).find(r => r.room === f.room);
      if (old) await f.store.removeRoom(f.sub, old);
      const { record } = await f.store.stageJoin(f.sub, { room: f.room, relay: f.relay, key: 'key', name: 'A', secret: 'a new invite' });
      const again = how === 'is joining' ? record : await f.store.commitJoin(f.sub, record, { member: 'm', name: 'A', access: 'viewer', admitted: true });
      f.renew();
      await f.leaving;
      expect(f.told()).toBe(0);
      expect(await f.store.rooms(f.sub)).toEqual([again]);
    } finally { f.end(); }
  });

  it('but a token that never comes holds a leave for two seconds at most', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const f = await waitingRoom();
      try {
        await vi.advanceTimersByTimeAsync(1_999);
        expect(f.left).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await f.leaving;
        expect(f.told()).toBe(0);
        expect(await f.store.rooms(f.sub)).toEqual([]);
      } finally { f.end(); }
    } finally { vi.useRealTimers(); }
  });
});

it('notifies another tab to forget a room and closes its old socket', async () => {
  const store = await BrowserStore.open(new IDBFactory());
  const sub = 'A', room = 'a'.repeat(32), relay = 'https://yoke.is';
  await store.signIn({ sub, name: sub, signedIn: true });
  await store.write(sub, { room, relay, key: 'key', name: 'A', member: 'm', admitted: true, events: { e1: { text: 'private' } } });
  const channel = crypto.randomUUID(), closed = vi.fn(), notify = vi.fn();
  const env = { fetch, token: async () => 'test', socket: () => ({ close: () => {} }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 };
  const first = createGuestBridge(store, env, () => sub, relay, [relay], new BroadcastChannel(channel));
  const second = createGuestBridge(store, { ...env, socket: () => ({ close: closed }) as unknown as WebSocket }, () => sub, relay, [relay], new BroadcastChannel(channel));
  try {
    await first.invoke('guest_open', { room });
    await second.invoke('guest_open', { room });
    await second.listen('guest-forgotten', notify);
    await first.invoke('guest_leave', { id: room });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith({ payload: { room } }));
    expect(closed).toHaveBeenCalledOnce();
    expect(await second.invoke('guest_view')).toBeNull();
    expect(await second.invoke('chat_history', { id: room })).toEqual([]);
  } finally { first.dispose(); second.dispose(); }
});

it('joins on the first click when a pending room with a refused invite gets a newer link', async () => {
  const { encode } = await import('./seal');
  const store = await BrowserStore.open(new IDBFactory()); const sub = 'A', room = 'e'.repeat(32), key = encode(new Uint8Array(32));
  await store.signIn({ sub, name: sub, signedIn: true });
  const pending = { room, relay: 'https://yoke.is', key, name: 'A', secret: 'refused-invite', last_seq: 3, events: { e1: { text: 'kept' } }, outbox: [{ id: 'queued', text: 'unsent', at: 1 }] };
  await store.write(sub, pending);
  const redeemed: string[] = [], sockets: WebSocket[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    const { invite } = JSON.parse(String(init.body));
    redeemed.push(invite);
    return invite === 'fresh-invite'
      ? new Response(JSON.stringify({ member: 'member-A', name: 'A', role: 'collaborator', admitted: true }), { status: 201 })
      : new Response(JSON.stringify({ error: 'invite_used_or_unknown' }), { status: 403 });
  }) as unknown as typeof globalThis.fetch;
  const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket: () => { const socket = { close: () => {}, send: () => {} } as unknown as WebSocket; sockets.push(socket); return socket; }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
  try {
    await bridge.invoke('guest_join', { link: `https://yoke.is/join/${room}#k=${key}&i=fresh-invite`, name: 'A' });
    // The relay has no membership from the old invite, so recovery falls back to an invite.
    expect(sockets).toHaveLength(1); expect(redeemed).toEqual([]);
    sockets[0].onclose!({ code: 4003, reason: 'not a member' } as CloseEvent);
    await expect.poll(async () => (await store.rooms(sub))[0]?.member).toBe('member-A');
    expect(redeemed).toEqual(['fresh-invite']);
    const saved = (await store.rooms(sub))[0];
    expect(saved).toMatchObject({ room, key, last_seq: 3, events: pending.events, outbox: pending.outbox });
    expect(saved.secret).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain('fresh-invite');
    expect(await bridge.invoke('guest_view')).toMatchObject({ room, member: 'member-A', problem: null });
  } finally { bridge.dispose(); store.db.close(); }
});

it('recovers membership from the old invite before using a newer link for the same pending room', async () => {
  const { encode } = await import('./seal');
  const store = await BrowserStore.open(new IDBFactory()); const sub = 'A', room = 'f'.repeat(32), key = encode(new Uint8Array(32));
  await store.signIn({ sub, name: sub, signedIn: true });
  await store.write(sub, { room, relay: 'https://yoke.is', key, name: 'A', secret: 'landed-invite' });
  let redeems = 0; const sockets: WebSocket[] = [];
  const bridge = createGuestBridge(store, { fetch: (async (url: string) => { if (url.endsWith('/redeem')) redeems++; throw new Error('must recover first'); }) as unknown as typeof fetch, token: async () => 'test', socket: () => { const socket = { close: () => {}, send: () => {} } as unknown as WebSocket; sockets.push(socket); return socket; }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
  try {
    await bridge.invoke('guest_join', { link: `https://yoke.is/join/${room}#k=${key}&i=newer-invite`, name: 'A' });
    sockets[0].onmessage!({ data: JSON.stringify({ type: 'hello', member: 'member-A', host: 'host', admitted: true, access: 'collaborator' }) } as MessageEvent);
    await expect.poll(async () => (await store.rooms(sub))[0].member).toBe('member-A');
    expect(redeems).toBe(0);
    expect(JSON.stringify(await store.rooms(sub))).not.toContain('newer-invite');
  } finally { bridge.dispose(); store.db.close(); }
});

it('closes a background recovery socket once hello completes its membership, keeping the selected room connected', async () => {
  const { encode } = await import('./seal');
  const store = await BrowserStore.open(new IDBFactory()); const sub = 'A', relay = 'https://yoke.is', key = encode(new Uint8Array(32));
  await store.signIn({ sub, name: sub, signedIn: true });
  const selected = '1'.repeat(32), background = '2'.repeat(32);
  for (const room of [selected, background]) await store.write(sub, { room, relay, key, name: 'A', secret: `invite-${room}` });
  const sockets = new Map<string, WebSocket>(), closed = new Set<string>();
  const socket = (url: string) => {
    const room = url.split('/rooms/')[1].split('/')[0];
    const ws = { close: () => { closed.add(room); }, send: () => {} } as unknown as WebSocket;
    sockets.set(room, ws); return ws;
  };
  const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, relay, [relay]);
  const hello = (room: string) => sockets.get(room)!.onmessage!({ data: JSON.stringify({ type: 'hello', member: `member-${room}`, host: 'host', admitted: true, access: 'collaborator' }) } as MessageEvent);
  try {
    await bridge.recoverPending();
    await expect.poll(() => sockets.size).toBe(2);
    expect(await bridge.invoke('guest_view')).toMatchObject({ room: selected });
    hello(background); hello(selected);
    await expect.poll(async () => (await store.rooms(sub)).every(record => record.member && !record.secret)).toBe(true);
    await expect.poll(() => closed.has(background)).toBe(true);
    expect(closed.has(selected)).toBe(false);
    expect(await bridge.invoke('guest_view')).toMatchObject({ room: selected, connected: true });
  } finally { bridge.dispose(); store.db.close(); }
});

describe('projects on the server', () => {
  const garden = { project: 'g'.repeat(32), name: 'Garden', role: 'viewer', host: 'Hana' };
  /** `shared` is another tab's store: tabs of one browser have one between them. */
  async function serverBridge(channel?: BroadcastChannel, shared?: BrowserStore) {
    let person = 'A';
    const store = shared ?? await BrowserStore.open(new IDBFactory());
    await store.signIn({ sub: 'A', name: 'Alice', signedIn: true });
    const net = { membership: undefined as string | undefined, token: async (): Promise<void> => {}, list: async (): Promise<object> => ({ projects: [], invites: [garden] }), join: 201, refusal: 'not_invited', asked: [] as unknown[], finish: 200, org: 200, leave: 200, left: async (): Promise<void> => {}, socket: null as WebSocket | null, calls: [] as string[] };
    const bridge = createGuestBridge(store, {
      token: async () => { await net.token(); return person; }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => Date.now(),
      socket: () => (net.socket = { send() {}, close() {} } as unknown as WebSocket),
      fetch: (async (url: string, init?: RequestInit) => {
        net.calls.push(`${init?.method ?? 'GET'} ${url.slice('https://yoke.is'.length)} ${init?.body ?? ''}`.trim());
        if (url === 'https://yoke.is/api/orgs/own') return net.org === 200 ? Response.json({ org: 'org_a', name: 'Alice' }) : Response.json({ error: 'org_refused' }, { status: net.org });
        if (url === 'https://yoke.is/api/rooms') return Response.json({ room: 'n'.repeat(32), org: 'org_a', kind: 'project' }, { status: 201 });
        if (url.endsWith('/import/finish')) {
          const status = net.finish;
          net.finish = 200;
          return Response.json(status === 200 ? { tasks: 0, comments: 0, memories: 0, seq: 1 } : { error: 'room_unavailable' }, { status });
        }
        if (url.endsWith('/import')) return Response.json({ tasks: 0, comments: 0, memories: 0, import: 'run-1' });
        if (url.endsWith('/name')) return Response.json({ seq: 2 });
        const path = url.slice('https://yoke.is/api/projects'.length);
        if (!path) return Response.json(await net.list());
        if (path.endsWith('/leave')) {
          await net.left();
          if (net.membership && JSON.parse(String(init?.body)).membership !== net.membership) return Response.json({ error: 'joined_again', membership: net.membership }, { status: 409 });
          return Response.json({}, { status: net.leave });
        }
        if (path.endsWith('/join')) {
          net.asked.push(JSON.parse(String(init?.body)));
          return Response.json(net.join === 201 ? { role: 'viewer', admitted: true } : { error: net.refusal }, { status: net.join });
        }
        return Response.json({ membership: net.membership, seq: 1, host: 'hana', channels: [{ id: 'general', name: 'General', agents: null, people: null }], tasks: [], requests: [], leases: [], members: [], messages: [{ seq: 1, at: 1, by: 'hana', ref: 'general', data: { id: 'm1', text: 'hi' } }] });
      }) as typeof fetch,
    }, () => person, 'https://yoke.is', ['https://yoke.is'], channel);
    return { bridge, net, store, as: (p: string) => { person = p; }, end: () => { bridge.dispose(); store.db.close(); } };
  }

  it('opens on a project of theirs with an invite waiting, and still offers the invite', async () => {
    const f = await serverBridge();
    const mine = { project: 'o'.repeat(32), name: 'Orchard', role: 'owner', admitted: true, host: 'Alice' };
    f.net.list = async () => ({ projects: [mine], invites: [garden] });
    try {
      expect(await f.bridge.invoke('app_mode', {})).toMatchObject({ rooms: [{ room: mine.project }] });
      expect(await f.bridge.invoke('web_invites', {})).toMatchObject({ invites: [garden] });
    } finally { f.end(); }
  });

  it("passes on which of the person's own addresses can't use an invite", async () => {
    const f = await serverBridge();
    f.net.list = async () => ({ projects: [], invites: [], uncounted: ['alice@acme.example'] });
    try {
      expect(await f.bridge.invoke('web_invites', {})).toEqual({ invites: [], failed: false, uncounted: ['alice@acme.example'] });
    } finally { f.end(); }
  });

  it('opens a joined project from the answer itself, whatever an older list still says', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = await serverBridge();
    try {
      expect(await f.bridge.invoke('web_invites', {})).toEqual({ invites: [garden], failed: false });
      // A second read starts before the join and answers after it.
      vi.setSystemTime(Date.now() + 60_000);
      let late = (_: object) => {};
      f.net.list = () => new Promise(r => { late = r; });
      const before = f.bridge.invoke('web_invites', {});
      const joining = f.bridge.invoke('web_accept_invite', { project: garden.project });
      await joining;
      late({ projects: [], invites: [garden] });
      await before;
      expect(await f.bridge.invoke('guest_view', {})).toMatchObject({ room: garden.project, name: 'Alice', access: 'viewer', admitted: true });
      expect(await f.bridge.invoke('list_projects', {})).toMatchObject([{ id: garden.project, name: 'Garden' }]);
      expect(await f.bridge.invoke('web_invites', {})).toMatchObject({ invites: [] });
    } finally { f.end(); vi.useRealTimers(); }
  }, 15_000);

  it("names a project the person was taken out of, though the list no longer has it", async () => {
    const store = await BrowserStore.open(new IDBFactory());
    await store.signIn({ sub: 'A', name: 'Alice', signedIn: true });
    let socket: WebSocket | undefined, now = 1, projects: object[] = [{ ...garden, admitted: true }];
    const bridge = createGuestBridge(store, {
      token: async () => 'A', persist: async () => {}, changed: () => {}, stale: () => {}, now: () => now,
      socket: () => (socket = { send() {}, close() {} } as unknown as WebSocket),
      fetch: (async (url: string) => Response.json(url.endsWith('/api/projects') ? { projects, invites: [] }
        : { seq: 1, host: 'hana', channels: [], tasks: [], requests: [], leases: [], members: [], messages: [] })) as typeof fetch,
    }, () => 'A', 'https://yoke.is', ['https://yoke.is']);
    try {
      await bridge.invoke('app_mode', {});
      await vi.waitFor(() => expect(socket).toBeDefined());
      // Taken out while this Mac slept: the list says so before the project's own connection does.
      now += 60_000; projects = [];
      socket!.onclose!({ code: 4003 } as CloseEvent);
      expect(await bridge.invoke('list_projects', {})).toEqual([]);
      expect(await bridge.invoke('guest_view', {})).toMatchObject({ revoked: true, server: { project: 'Garden' } });
    } finally { bridge.dispose(); store.db.close(); }
  });

  it('keeps the other projects and invites when one is left while the list is being read', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = await serverBridge();
    const left = { ...garden, admitted: true };
    const orchard = { project: 'o'.repeat(32), name: 'Orchard', role: 'viewer', admitted: true, host: 'Hana' };
    const invite = { project: 'i'.repeat(32), name: 'Island', role: 'viewer', host: 'Hana' };
    try {
      f.net.list = async () => ({ projects: [left, orchard], invites: [invite] });
      await f.bridge.invoke('app_mode', {});
      await f.bridge.invoke('guest_open', { room: left.project });
      vi.setSystemTime(Date.now() + 60_000);
      let late = (_: object) => {};
      f.net.list = () => new Promise(r => { late = r; });
      const reads = () => f.net.calls.filter(c => c === 'GET /api/projects').length;
      const before = reads();
      const listing = f.bridge.invoke('list_projects', {}), inviting = f.bridge.invoke('web_invites', {});
      await vi.waitFor(() => expect(reads()).toBeGreaterThan(before));
      await f.bridge.invoke('guest_leave', { id: left.project });
      late({ projects: [left, orchard], invites: [invite] });
      expect(await listing).toMatchObject([{ id: orchard.project }]);
      expect(await inviting).toMatchObject({ invites: [invite] });
    } finally { f.end(); vi.useRealTimers(); }
  }, 15_000);

  it('reads the list again after a leave, however fresh the one held', async () => {
    const f = await serverBridge();
    const orchard = { project: 'o'.repeat(32), name: 'Orchard', role: 'viewer', admitted: true, host: 'Hana' };
    try {
      f.net.list = async () => ({ projects: [{ ...garden, admitted: true }], invites: [] });
      await f.bridge.invoke('app_mode', {});
      f.net.list = async () => ({ projects: [orchard], invites: [] });
      await f.bridge.invoke('guest_leave', { id: garden.project });
      expect(await f.bridge.invoke('list_projects', {})).toMatchObject([{ id: orchard.project }]);
    } finally { f.end(); }
  });

  it('joins a project open to a domain through that domain, and names it when the server says no', async () => {
    const f = await serverBridge();
    try {
      const open = { ...garden, domain: 'ibm.com' };
      f.net.list = async () => ({ projects: [], invites: [open] });
      f.net.join = 403;
      f.net.refusal = 'not_at_domain';
      await expect(f.bridge.invoke('web_accept_invite', { project: garden.project })).rejects.toThrow('This project is for people at ibm.com. Log in with your ibm.com email.');
      f.net.join = 201;
      await f.bridge.invoke('web_accept_invite', { project: garden.project });
      expect(f.net.asked).toEqual([{ id: expect.any(String), domain: 'ibm.com' }, { id: expect.any(String), domain: 'ibm.com' }]);
      expect(await f.bridge.invoke('list_projects', {})).toMatchObject([{ id: garden.project, name: 'Garden' }]);
    } finally { f.end(); }
  });

  it('makes a named project on the server and opens it; trying again after a failure finishes the same room', async () => {
    const f = await serverBridge();
    f.net.list = async () => ({ projects: [], invites: [] });
    f.net.finish = 503;
    const made = 'n'.repeat(32);
    try {
      await expect(f.bridge.invoke('web_create_project', { name: '  Garden plans ' })).rejects.toThrow("Yoke couldn't do that just now. Try again.");
      expect(await f.bridge.invoke('web_create_project', { name: 'Garden plans' })).toMatchObject({ room: made });
      const sent = f.net.calls.map(c => c.replace(/"id":"[^"]+",?/, ''));
      expect(sent.slice(0, 7)).toEqual([
        'POST /api/orgs/own {}',
        'POST /api/rooms {"org":"org_a","kind":"project","guest_scope":"project"}',
        `POST /api/projects/${made}/import {"first":true}`,
        `POST /api/projects/${made}/import/finish {"import":"run-1","tasks":0,"comments":0,"memories":0}`,
        // The second try makes no second room: it finishes the first.
        `POST /api/projects/${made}/import {"first":true}`,
        `POST /api/projects/${made}/import/finish {"import":"run-1","tasks":0,"comments":0,"memories":0}`,
        `PATCH /api/projects/${made}/name {"name":"Garden plans"}`,
      ]);
      expect(await f.bridge.invoke('list_projects', {})).toMatchObject([{ id: made, name: 'Garden plans' }]);
      // The window names every project it opens, one on the server too.
      await expect(f.bridge.invoke('set_title', { title: 'Garden plans' })).resolves.toBeUndefined();
    } finally { f.end(); }
  });

  it('makes a project named helper, which is not the name of Help', async () => {
    const f = await serverBridge();
    f.net.list = async () => ({ projects: [], invites: [] });
    try {
      expect(await f.bridge.invoke('web_create_project', { name: 'helper' })).toMatchObject({ room: 'n'.repeat(32) });
    } finally { f.end(); }
  });

  it('makes no project for someone signed out, without a name, or named help', async () => {
    const f = await serverBridge();
    try {
      await expect(f.bridge.invoke('web_create_project', { name: ' ' })).rejects.toMatchObject({ message: 'Give the project a name.' });
      await expect(f.bridge.invoke('web_create_project', { name: 'help' })).rejects.toMatchObject({ message: "help is used by Yoke's Help: choose another name." });
      await expect(f.bridge.invoke('web_create_project', { name: 'Help' })).rejects.toMatchObject({ message: "Help is used by Yoke's Help: choose another name." });
      f.as('');
      await expect(f.bridge.invoke('web_create_project', { name: 'Garden' })).rejects.toMatchObject({ message: 'Sign in to make a project on yoke.is.' });
      expect(f.net.calls.filter(c => c.startsWith('POST'))).toEqual([]);
    } finally { f.end(); }
  });

  it("says a refused account can't make projects, without asking to try again", async () => {
    const f = await serverBridge();
    f.net.org = 403;
    try {
      await expect(f.bridge.invoke('web_create_project', { name: 'Garden' })).rejects.toThrow("Yoke can't make projects for this account. Ask for help at yoke.is/support.");
      expect(f.net.calls.filter(c => c.startsWith('POST'))).toEqual(['POST /api/orgs/own {}']);
    } finally { f.end(); }
  });

  it("keeps a project's line when the server couldn't ask it", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = await serverBridge();
    try {
      await f.bridge.invoke('web_invites', {});
      await f.bridge.invoke('web_accept_invite', { project: garden.project });
      vi.setSystemTime(Date.now() + 60_000);
      f.net.list = async () => ({ projects: [], invites: [], incomplete: true });
      expect(await f.bridge.invoke('list_projects', {})).toMatchObject([{ id: garden.project }]);
      vi.setSystemTime(Date.now() + 60_000);
      f.net.list = async () => ({ projects: [], invites: [] });
      expect(await f.bridge.invoke('list_projects', {})).toEqual([]);
    } finally { f.end(); vi.useRealTimers(); }
  });

  it("shows nothing of one account's project to the next", async () => {
    const f = await serverBridge();
    try {
      await f.bridge.invoke('web_accept_invite', { project: garden.project });
      expect(await f.bridge.invoke('chat_history', { id: garden.project })).toHaveLength(1);
      f.net.list = async () => ({ projects: [], invites: [] });
      f.as('B');
      expect(await f.bridge.invoke('list_projects', {})).toEqual([]);
      expect(await f.bridge.invoke('guest_view', {})).toBeNull();
      expect(await f.bridge.invoke('chat_history', { id: garden.project })).toEqual([]);
      await expect(f.bridge.invoke('guest_open', { room: garden.project })).rejects.toBeDefined();
    } finally { f.end(); }
  });

  describe('left in another tab', () => {
    const shed = { ...garden, project: 's'.repeat(32), name: 'Shed' };
    const both = async () => ({ projects: [garden, shed].map(p => ({ ...p, admitted: true })), invites: [] });
    /** Two tabs of one browser; the first has Garden open. */
    async function tabs() {
      const name = crypto.randomUUID(), told = vi.fn();
      const first = await serverBridge(new BroadcastChannel(name)), second = await serverBridge(new BroadcastChannel(name));
      first.net.list = second.net.list = both;
      await first.bridge.invoke('guest_open', { room: garden.project });
      await second.bridge.listen('guest-forgotten', told);
      return { first, second, told, end: () => { first.end(); second.end(); } };
    }

    it('is closed here too, and leaves the list', async () => {
      const { first, second, told, end } = await tabs();
      try {
        await second.bridge.invoke('guest_open', { room: garden.project });
        second.net.list = async () => ({ projects: [{ ...shed, admitted: true }], invites: [] });
        await first.bridge.invoke('guest_leave', { id: garden.project });
        await vi.waitFor(() => expect(told).toHaveBeenCalledWith({ payload: { room: garden.project } }));
        expect(await second.bridge.invoke('guest_view', {})).toBeNull();
        expect(await second.bridge.invoke('list_projects', {})).toMatchObject([{ id: shed.project }]);
      } finally { end(); }
    });

    it('is forgotten here while another project stays open', async () => {
      const { first, second, told, end } = await tabs();
      try {
        await second.bridge.invoke('guest_open', { room: shed.project });
        await first.bridge.invoke('guest_leave', { id: garden.project });
        await vi.waitFor(() => expect(told).toHaveBeenCalledWith({ payload: { room: garden.project } }));
        expect(await second.bridge.invoke('guest_view', {})).toMatchObject({ room: shed.project });
      } finally { end(); }
    });

    it('is left for this tab to find out about when the person was taken out of it with it open here', async () => {
      const { first, second, told, end } = await tabs();
      try {
        await second.bridge.invoke('guest_open', { room: garden.project });
        await vi.waitFor(() => expect(first.net.socket?.onclose).toBeTruthy());
        first.net.socket!.onclose!({ code: 4003 } as CloseEvent);
        expect(await first.bridge.invoke('guest_view', {})).toMatchObject({ revoked: true });
        await first.bridge.invoke('guest_leave', { id: garden.project });
        await first.bridge.invoke('guest_open', { room: shed.project });
        await first.bridge.invoke('guest_leave', { id: shed.project });
        await vi.waitFor(() => expect(told).toHaveBeenCalled());
        expect(told.mock.calls).toEqual([[{ payload: { room: shed.project } }]]);
        expect(await second.bridge.invoke('guest_view', {})).toMatchObject({ room: garden.project, removed: false });
      } finally { end(); }
    });

    it('is forgotten here when the person was taken out of it, while another project is open', async () => {
      const { first, second, told, end } = await tabs();
      try {
        await second.bridge.invoke('guest_open', { room: shed.project });
        await vi.waitFor(() => expect(first.net.socket?.onclose).toBeTruthy());
        first.net.socket!.onclose!({ code: 4003 } as CloseEvent);
        await first.bridge.invoke('guest_leave', { id: garden.project });
        await vi.waitFor(() => expect(told).toHaveBeenCalledWith({ payload: { room: garden.project } }));
        expect(await second.bridge.invoke('guest_view', {})).toMatchObject({ room: shed.project });
      } finally { end(); }
    });

    it('is not taken from a tab where someone else is signed in', async () => {
      const { first, second, told, end } = await tabs();
      try {
        second.as('B');
        await second.store.signIn({ sub: 'B', name: 'Bob', signedIn: true });
        await second.bridge.invoke('guest_open', { room: garden.project });
        await first.bridge.invoke('guest_leave', { id: garden.project });
        // The same person's leave, heard after it, shows the first was read and passed over.
        first.as('B');
        await first.store.signIn({ sub: 'B', name: 'Bob', signedIn: true });
        await first.bridge.invoke('guest_open', { room: shed.project });
        await first.bridge.invoke('guest_leave', { id: shed.project });
        await vi.waitFor(() => expect(told).toHaveBeenCalled());
        expect(told.mock.calls).toEqual([[{ payload: { room: shed.project } }]]);
      } finally { end(); }
    });
  });

  it("lists a project still on its creator's Mac, and says why it doesn't open yet", async () => {
    const f = await serverBridge();
    const kept = { project: 'k'.repeat(32), name: null, role: 'owner', admitted: true, host: 'Alice', onServer: false };
    f.net.list = async () => ({ projects: [kept], invites: [] });
    try {
      // Arriving opens no project: the only one listed can't open here yet.
      expect(await f.bridge.invoke('app_mode', {})).toMatchObject({ rooms: [] });
      expect(await f.bridge.invoke('list_projects', {})).toMatchObject([{ id: kept.project, name: "Project on Alice's Mac", on_mac: true, subtitle: "Opens fully here once it moves to Yoke's server" }]);
      await expect(f.bridge.invoke('guest_open', { room: kept.project })).rejects.toMatchObject({ message: "This project is still on Alice's Mac. It opens fully here once it moves to Yoke's server." });
      expect(await f.bridge.invoke('guest_view', {})).toBeNull();
    } finally { f.end(); }
  });

  it("shows a project still on a Mac from this browser's key to it, only for a relay it goes to", async () => {
    for (const [relay, kept] of [['https://yoke.is', true], ['https://elsewhere.example', false]] as const) {
      const f = await serverBridge();
      const room = 'm'.repeat(32);
      await f.store.write('A', { room, relay, key: 'key', name: 'Alice', member: 'mem-a', projectName: 'Garden' });
      f.net.list = async () => ({ projects: [{ project: room, name: null, role: 'collaborator', admitted: true, host: 'Hana', onServer: false }], invites: [] });
      try {
        const listed = await f.bridge.invoke<{ name: string; on_mac?: true }[]>('list_projects', {});
        expect(listed).toMatchObject([kept ? { id: room, name: 'Garden' } : { id: room, name: "Project on Hana's Mac", on_mac: true }]);
        if (kept) expect(listed[0].on_mac).toBeUndefined();
        else await expect(f.bridge.invoke('guest_open', { room })).rejects.toMatchObject({ message: "This project is still on Hana's Mac. It opens fully here once it moves to Yoke's server." });
      } finally { f.end(); }
    }
  });

  /** Garden, moved to the server and opened from its list, with the copy kept here from when it was on a Mac. */
  async function movedProject(channel?: BroadcastChannel) {
    const f = await serverBridge(channel);
    await f.store.write('A', { room: garden.project, relay: 'https://yoke.is', key: 'key', name: 'Alice', member: 'mem-a', admitted: true, projectName: 'Garden' });
    f.net.list = async () => ({ projects: [{ ...garden, admitted: true, onServer: true }], invites: [] });
    await f.bridge.invoke('list_projects', {});
    expect(await f.bridge.invoke('guest_open', { room: garden.project })).toMatchObject({ server: expect.anything() });
    return f;
  }
  const kept = async (f: { store: BrowserStore }) => (await f.store.rooms('A')).map(r => r.room);

  it('leaves no saved copy of a project opened from the server, in this tab or another', async () => {
    const name = crypto.randomUUID(), closed = vi.fn(), forgotten = vi.fn();
    const f = await movedProject(new BroadcastChannel(name));
    // The other tab couldn't read the list, so it has the saved copy open.
    const other = createGuestBridge(f.store, { fetch, token: async () => 'A', persist: async () => {}, changed: () => {}, stale: () => {}, now: () => Date.now(),
      socket: () => ({ send() {}, close: closed }) as unknown as WebSocket }, () => 'A', 'https://yoke.is', ['https://yoke.is'], new BroadcastChannel(name));
    try {
      await other.invoke('guest_open', { room: garden.project });
      await other.listen('guest-forgotten', forgotten);
      await f.bridge.invoke('guest_leave', { id: garden.project });
      expect(f.net.calls.filter(c => c.startsWith(`POST /api/projects/${garden.project}/leave`))).toHaveLength(1);
      expect(await kept(f)).toEqual([]);
      f.net.list = async () => ({ projects: [], invites: [] });
      expect(await f.bridge.invoke('list_projects', {})).toEqual([]);
      await vi.waitFor(() => expect(forgotten).toHaveBeenCalledWith({ payload: { room: garden.project } }));
      expect(closed).toHaveBeenCalledOnce();
      expect(await other.invoke('guest_view')).toBeNull();
      expect(forgotten).toHaveBeenCalledOnce();
    } finally { other.dispose(); f.end(); }
  });

  it('leaves another tab to find out for itself that the person was taken out, though the saved copy goes', async () => {
    const name = crypto.randomUUID(), told = vi.fn();
    const shed = { ...garden, project: 's'.repeat(32), name: 'Shed' };
    const first = await movedProject(new BroadcastChannel(name)), second = await serverBridge(new BroadcastChannel(name), first.store);
    first.net.list = second.net.list = async () => ({ projects: [garden, shed].map(p => ({ ...p, admitted: true, onServer: true })), invites: [] });
    try {
      await first.store.write('A', { room: shed.project, relay: 'https://yoke.is', key: 'key', name: 'Alice', member: 'mem-s', admitted: true, projectName: 'Shed' });
      // The same saved join is still being recovered by the other tab.
      const gardenJoin = (await first.store.rooms('A')).find(r => r.room === garden.project)!.join_id;
      await first.store.write('A', { room: garden.project, relay: 'https://yoke.is', key: 'key', name: 'Alice', secret: 'invite', join_id: gardenJoin });
      await second.bridge.recoverPending();
      await second.bridge.invoke('list_projects', {});
      expect(await second.bridge.invoke('guest_open', { room: garden.project })).toMatchObject({ server: expect.anything() });
      await second.bridge.listen('guest-forgotten', told);
      await vi.waitFor(() => expect(first.net.socket?.onclose).toBeTruthy());
      first.net.socket!.onclose!({ code: 4003 } as CloseEvent);
      await first.bridge.invoke('guest_leave', { id: garden.project });
      // Leaving Shed sends the same two messages, so hearing both shows Garden's were read and passed over.
      await first.bridge.invoke('list_projects', {});
      await first.bridge.invoke('guest_open', { room: shed.project });
      await first.bridge.invoke('guest_leave', { id: shed.project });
      expect(await kept(first)).toEqual([]);
      await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(2));
      // Nothing is left for this command to find missing either.
      expect(await second.bridge.invoke('guest_view', {})).toMatchObject({ room: garden.project, removed: false });
      expect(told.mock.calls).toEqual([[{ payload: { room: shed.project } }], [{ payload: { room: shed.project } }]]);
      // A copy left from its own view, with nobody taken out, is still told here.
      const channel = new BroadcastChannel(name);
      channel.postMessage({ room: garden.project, join_id: gardenJoin });
      await vi.waitFor(() => expect(told).toHaveBeenLastCalledWith({ payload: { room: garden.project } }));
      channel.close();
    } finally { second.end(); first.end(); }
  });

  it("doesn't tell another tab to forget a project joined again while the server answered", async () => {
    const name = crypto.randomUUID(), told = vi.fn();
    const shed = { ...garden, project: 's'.repeat(32), name: 'Shed' };
    const first = await serverBridge(new BroadcastChannel(name)), second = await serverBridge(new BroadcastChannel(name), first.store);
    first.net.list = second.net.list = async () => ({ projects: [garden, shed].map(p => ({ ...p, admitted: true, onServer: true })), invites: [] });
    try {
      await first.bridge.invoke('guest_open', { room: garden.project });
      await second.bridge.invoke('guest_open', { room: garden.project });
      await second.bridge.listen('guest-forgotten', told);
      first.net.left = async () => {
        first.net.left = async () => {};
        const { record } = await first.store.stageJoin('A', { room: garden.project, relay: 'https://yoke.is', key: 'key', name: 'Alice', secret: 'a new invite' });
        await first.store.commitJoin('A', record, { member: 'mem-a', name: 'Alice', access: 'viewer', admitted: true });
      };
      await first.bridge.invoke('guest_leave', { id: garden.project });
      // Leaving Shed is told, so hearing it shows nothing was said of Garden.
      await first.bridge.invoke('guest_open', { room: shed.project });
      await first.bridge.invoke('guest_leave', { id: shed.project });
      await vi.waitFor(() => expect(told).toHaveBeenCalled());
      expect(told.mock.calls).toEqual([[{ payload: { room: shed.project } }]]);
      expect(await second.bridge.invoke('guest_view', {})).toMatchObject({ room: garden.project });
    } finally { second.end(); first.end(); }
  });

  it.each(['its sign-in token', "the server's answer"])('a leave still waiting for %s spares a join another tab makes meanwhile', async (wait) => {
    const f = await serverBridge();
    f.net.list = async () => ({ projects: [{ ...garden, admitted: true, onServer: true }], invites: [] });
    try {
      await f.bridge.invoke('guest_open', { room: garden.project });
      const again = async () => {
        const { record } = await f.store.stageJoin('A', { room: garden.project, relay: 'https://yoke.is', key: 'key', name: 'Alice', secret: 'a new invite' });
        await f.store.commitJoin('A', record, { member: 'mem-a', name: 'Alice', access: 'viewer', admitted: true });
      };
      let joined: Promise<void> | undefined;
      f.net[wait === 'its sign-in token' ? 'token' : 'left'] = () => joined ??= again();
      const leaving = f.bridge.invoke('guest_leave', { id: garden.project });
      const told = () => f.net.calls.filter(c => c.includes('/leave')).length;
      if (wait === 'its sign-in token') {
        await expect(leaving).rejects.toEqual({ kind: 'failed', message: "You joined this project again, so Yoke didn't leave it." });
        expect(told()).toBe(0);
        expect(await f.bridge.invoke('guest_view', {})).toMatchObject({ room: garden.project });
      } else {
        // A request already sent can't be taken back, and it went out before that join.
        await leaving;
        expect(told()).toBe(1);
        expect(await f.bridge.invoke('guest_view', {})).toBeNull();
      }
      expect(await kept(f)).toEqual([garden.project]);
    } finally { f.end(); }
  });

  it('reopens a waiting server project from its listed membership before a delayed-token Leave', async () => {
    const f = await serverBridge();
    const first = '1'.repeat(32), newer = '2'.repeat(32);
    f.net.membership = first;
    f.net.list = async () => ({ projects: [{ ...garden, admitted: false, membership: f.net.membership }], invites: [] });
    try {
      // A fresh bridge has no join response or saved room: only the project list from reload.
      expect(await f.store.rooms('A')).toEqual([]);
      await f.bridge.invoke('guest_open', { room: garden.project });
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>(r => { entered = r; });
      const held = new Promise<void>(r => { release = r; });
      f.net.token = async () => { entered(); await held; };
      const leaving = f.bridge.invoke('guest_leave', { id: garden.project });
      const refused = expect(leaving).rejects.toMatchObject({ message: "You joined this project again, so Yoke didn't leave it." });
      await started; f.net.membership = newer; f.net.token = async () => {}; release(); await refused;
      expect(f.net.calls).not.toContainEqual(expect.stringContaining('/members'));
      expect(f.net.calls.find(c => c.startsWith(`POST /api/rooms/${garden.project}/leave`))).toContain(first);
      expect(await f.bridge.invoke('guest_view', {})).toMatchObject({ room: garden.project, admitted: false });
      await f.bridge.invoke('guest_leave', { id: garden.project });
      expect(f.net.calls.filter(c => c.startsWith(`POST /api/rooms/${garden.project}/leave`)).at(-1)).toContain(newer);
      expect(await f.bridge.invoke('guest_view', {})).toBeNull();
    } finally { f.end(); }
  });

  it.each(['token', 'left'] as const)('names the server join before its %s waits, and a second Leave works', async wait => {
    const f = await serverBridge();
    const first = '1'.repeat(32), again = '2'.repeat(32);
    const saved = { room: garden.project, relay: 'https://yoke.is', key: 'key', name: 'Alice', member: 'mem-a', membership: 'old-browser-copy', join_id: 'old-copy' };
    await f.store.write('A', saved);
    f.net.membership = first;
    f.net.list = async () => ({ projects: [{ ...garden, admitted: true }], invites: [] });
    try {
      await f.bridge.invoke('list_projects');
      await f.bridge.invoke('guest_open', { room: garden.project });
      let entered!: () => void, release!: () => void;
      const held = new Promise<void>(r => { release = r; });
      const started = new Promise<void>(r => { entered = r; });
      f.net[wait] = async () => { entered(); await held; };
      const leaving = f.bridge.invoke('guest_leave', { id: garden.project });
      const refused = expect(leaving).rejects.toMatchObject({ message: "You joined this project again, so Yoke didn't leave it." });
      await started;
      // A different browser or an emailed invite changes the relay, with no local store write.
      f.net.membership = again;
      f.net[wait] = async () => {};
      release(); await refused;
      expect(JSON.parse(f.net.calls.find(c => c.startsWith(`POST /api/projects/${garden.project}/leave`))!.split(' ').slice(2).join(' ')).membership).toBe(first);
      expect(await kept(f)).toEqual([garden.project]);
      expect(await f.bridge.invoke('guest_view')).toMatchObject({ room: garden.project });
      await f.bridge.invoke('guest_leave', { id: garden.project });
      expect(await kept(f)).toEqual([]);
      expect(await f.bridge.invoke('guest_view')).toBeNull();
    } finally { f.end(); }
  });

  it('a server Leave refreshes a locally newer join so the next press can leave it', async () => {
    const f = await movedProject();
    const newer = '2'.repeat(32);
    try {
      const old = (await f.store.rooms('A')).find(r => r.room === garden.project)!;
      await f.store.removeRoom('A', old);
      const { record } = await f.store.stageJoin('A', { room: garden.project, relay: 'https://yoke.is', key: 'key', name: 'Alice', secret: 'new-invite' });
      await f.store.commitJoin('A', record, { name: 'Alice', member: 'mem-a', access: 'viewer', admitted: true, membership: newer });
      f.net.membership = newer;
      await expect(f.bridge.invoke('guest_leave', { id: garden.project })).rejects.toMatchObject({ message: "You joined this project again, so Yoke didn't leave it." });
      expect(await kept(f)).toEqual([garden.project]);
      await f.bridge.invoke('guest_leave', { id: garden.project });
      expect(await kept(f)).toEqual([]);
      expect(f.net.calls.filter(c => c.startsWith(`POST /api/projects/${garden.project}/leave`))).toHaveLength(1);
    } finally { f.end(); }
  });

  it("a removed server view never deletes the saved copy of a newer join", async () => {
    const f = await movedProject();
    try {
      await vi.waitFor(() => expect(f.net.socket?.onclose).toBeTruthy());
      f.net.socket!.onclose!({ code: 4003 } as CloseEvent);
      const old = (await f.store.rooms('A'))[0];
      await f.store.removeRoom('A', old);
      const { record } = await f.store.stageJoin('A', { room: garden.project, relay: 'https://yoke.is', key: 'new-key', name: 'Alice', secret: 'new-invite' });
      const newer = await f.store.commitJoin('A', record, { member: 'mem-a', name: 'Alice', access: 'viewer', admitted: true });
      expect(newer.join_id).not.toBe(old.join_id);
      await f.bridge.invoke('guest_leave', { id: garden.project });
      expect(await f.store.rooms('A')).toEqual([newer]);
      expect(f.net.calls.filter(c => c.includes('/leave'))).toEqual([]);
    } finally { f.end(); }
  });

  it("keeps the saved copy, and the project open, when the server doesn't take the leave", async () => {
    const f = await movedProject();
    f.net.leave = 503;
    try {
      await expect(f.bridge.invoke('guest_leave', { id: garden.project })).rejects.toThrow("Yoke couldn't do that just now. Try again.");
      expect(await kept(f)).toEqual([garden.project]);
      expect(await f.bridge.invoke('guest_view', {})).toMatchObject({ room: garden.project, removed: false });
    } finally { f.end(); }
  });

  it('drops the saved copy when someone already removed from the project leaves it', async () => {
    const f = await movedProject();
    try {
      await vi.waitFor(() => expect(f.net.socket?.onclose).toBeTruthy());
      f.net.socket!.onclose!({ code: 4003 } as CloseEvent);
      expect(await f.bridge.invoke('guest_view', {})).toMatchObject({ removed: true });
      await f.bridge.invoke('guest_leave', { id: garden.project });
      expect(await kept(f)).toEqual([]);
      expect(f.net.calls.filter(c => c.includes('/leave'))).toEqual([]);
    } finally { f.end(); }
  });

  it('stops a join that was still being recovered in the background when its project is left', async () => {
    const f = await serverBridge();
    const joining = vi.fn();
    await f.store.write('A', { room: garden.project, relay: 'https://yoke.is', key: 'key', name: 'Alice', secret: 'invite', join_id: 'j1' });
    f.net.list = async () => ({ projects: [{ ...garden, admitted: true, onServer: true }], invites: [] });
    try {
      await f.bridge.recoverPending();
      await f.bridge.listen('guest-forgotten', joining);
      await f.bridge.invoke('list_projects', {});
      await f.bridge.invoke('guest_open', { room: garden.project });
      await f.bridge.invoke('guest_leave', { id: garden.project });
      expect(await kept(f)).toEqual([]);
      // Nothing is left for the next command to find missing.
      await f.bridge.invoke('list_projects', {});
      expect(joining).not.toHaveBeenCalled();
    } finally { f.end(); }
  });

  it('says the invite is gone, and opens nothing, when the server refuses it', async () => {
    const f = await serverBridge();
    f.net.join = 403;
    try {
      await expect(f.bridge.invoke('web_accept_invite', { project: garden.project })).rejects.toThrow('withdrawn or has run out');
      expect(await f.bridge.invoke('guest_view', {})).toBeNull();
    } finally { f.end(); }
  });
});

describe("a joined project's pictures", () => {
  const GIF = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
  const said = (id: string, text: string) => ({ type: 'sent', id, at: 1, text, to: 'P', label: 'Yoke' });
  async function opened(events: Record<string, unknown>, more: object = {}) {
    const store = await BrowserStore.open(new IDBFactory()); const sub = 'A', room = 'a'.repeat(32), other = 'b'.repeat(32);
    await store.signIn({ sub, name: sub, signedIn: true });
    await store.write(sub, { room: other, relay: 'https://yoke.is', key: 'key', member: 'm', name: 'A', events: { e1: said('x', `![secret](${GIF})`) } });
    await store.write(sub, { room, relay: 'https://yoke.is', key: 'key', member: 'm', name: 'A', events, ...more });
    const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket: () => ({ close: () => {} }) as unknown as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1 }, () => sub, 'https://yoke.is', ['https://yoke.is']);
    await bridge.invoke('guest_open', { room });
    return { bridge, store, sub, room, other, image: (reference: string, id = room) => bridge.invoke('chat_image', { id, reference }) };
  }

  it('stay out of every read of a 64-picture chat until the window asks for one', async () => {
    const picture = (n: number) => `data:image/png;base64,${btoa('\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x06\x40\0\0\x03\x84' + String.fromCharCode(n).repeat(97_476))}`;
    const events = Object.fromEntries(Array.from({ length: 64 }, (_, n) => [`e${n + 5}`, said(`s${n}`, `Shot ${n}\n![shot](${picture(n)})`)]));
    const f = await opened(events);
    try {
      expect(JSON.stringify(events).length).toBeGreaterThan(8_000_000);
      for (const cmd of ['chat_history', 'chat_poll', 'chat_outbox', 'chat_poll']) {
        const read = JSON.stringify(await f.bridge.invoke(cmd, { id: f.room }));
        expect(read.length).toBeLessThan(20_000);
        expect(read).not.toContain('base64');
        for (const n of [0, 9, 63]) expect(read).toContain(`![shot](yoke-image:${f.room}.${n + 5}.0.${picture(n).length}.1600.900)`);
      }
      for (const n of [0, 9, 63]) expect(await f.image(`yoke-image:${f.room}.${n + 5}.0.${picture(n).length}.1600.900`)).toBe(picture(n));
      // What is saved stays as it was.
      expect((await f.store.rooms(f.sub)).find(r => r.room === f.room)!.events).toEqual(events);
    } finally { f.bridge.dispose(); }
  });

  it('come only from what that project shows', async () => {
    const shared = { channels: [{ id: 'open', name: 'open', at: 1 }], names: {}, placed: { hidden: 'plans' } };
    const f = await opened({ e1: said('shown', `![a](${GIF})`), e2: said('hidden', `![b](${GIF})`), e3: said('names', `![c](yoke-image:${'b'.repeat(32)}.1.0.1)`) }, { shared });
    try {
      expect(await f.image(`yoke-image:${f.room}.1.0.1`)).toBe(GIF);
      expect(await f.image(`yoke-image:${f.other}.1.0.1`, f.other)).toBe(GIF);
      for (const refused of [`yoke-image:${f.other}.1.0.1`, `yoke-image:${f.room}.2.0.1`, `yoke-image:${f.room}.1.1.1`, `yoke-image:${f.room}.3.0.1`, `yoke-image:${f.room}.9.0.1`, `${f.room}.1.0.1`]) {
        await expect(f.image(refused), refused).rejects.toMatchObject({ kind: 'invalid' });
      }
      await expect(f.image(`yoke-image:${f.room}.1.0.1`, 'c'.repeat(32))).rejects.toMatchObject({ kind: 'invalid' });
    } finally { f.bridge.dispose(); }
  });
});
