import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { BrowserStore } from './store';
import { createGuestBridge } from './tauri';
import { encode, open, seal } from './seal';

const room = 'a'.repeat(32), relay = 'https://yoke.is', person = 'guest', host = 'fixture-host';
const key = new Uint8Array(32).fill(7);
const bytes = (data: unknown) => new TextEncoder().encode(typeof data === 'string' ? data : JSON.stringify(data));
const item = { id: '01JFDEMQ000000000000000001', kind: 'file', title: 'Plan.txt', mime: 'text/plain', size: 5, added_at: 1 };

type Asked = { req: string; ask: Record<string, unknown>; recipient: string; private_reply: boolean };

async function guest(access = 'viewer', admitted = true) {
  const store = await BrowserStore.open(new IDBFactory());
  await store.signIn({ sub: person, name: 'Sam', signedIn: true });
  await store.write(person, { room, relay, key: encode(key), name: 'Sam', member: 'me', admitted });
  const asked: Asked[] = [];
  const send = vi.fn((text: string) => {
    const sent = JSON.parse(text);
    if (sent.type !== 'presence') return;
    const { id, plain } = open(key, 'guest', 'presence', room, sent.body);
    const part = JSON.parse(new TextDecoder().decode(plain));
    expect(id).toBe(`lib-${part.req}-0`);
    expect(part).toMatchObject({ part: 0, parts: 1 });
    asked.push({ ...part, ask: JSON.parse(atob(part.data).trim()) });
  });
  const socket = { send, close: vi.fn(), readyState: 1 } as unknown as WebSocket;
  const bridge = createGuestBridge(store, { fetch: async () => Response.json({ projects: [], invites: [] }), token: async () => 'test', socket: () => socket,
    persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 }, () => person, relay, [relay]);
  await bridge.invoke('guest_open', { room });
  const frame = (data: object) => socket.onmessage!({ data: JSON.stringify(data) } as MessageEvent);
  const presence = (id: string, data: unknown, from = host) => frame({ type: 'presence', from, body: seal(key, 'host', 'presence', room, id, bytes(data)) });
  frame({ type: 'hello', host, member: 'me', admitted, access });
  await vi.waitFor(async () => expect(await bridge.invoke('guest_view')).toMatchObject({ admitted, access }));
  /** The host's answer, cut into `cut` parts. */
  const answer = (req: string, header: object, body = '', cut = 1, recipient = 'me') => {
    const data = btoa(`${JSON.stringify(header)}\n${body}`);
    const size = Math.ceil(data.length / cut / 4) * 4;
    return Array.from({ length: cut }, (_, part) => () => presence(`lib-${req}-${part}`, { req, recipient, part, parts: cut, data: data.slice(part * size, (part + 1) * size) }));
  };
  const nextAsk = async (n = 1) => { await vi.waitFor(() => expect(asked).toHaveLength(n)); return asked[n - 1]; };
  const shareChannels = (channels: object[]) => frame({ type: 'dm', from: host, seq: 1, body: seal(key, 'host', 'dm', room, 'dk-1',
    bytes({ kind: 'channels', from: host, to: 'me', keys: {}, shared: { channels, names: {}, placed: {} } })) });
  return { bridge, store, socket, presence, shareChannels, answer, asked, nextAsk, done: () => { bridge.dispose(); store.db.close(); } };
}
let g: Awaited<ReturnType<typeof guest>>;
const online = () => g.presence('host', { host: 'online', libraryUnicast: true });

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true }); });
afterEach(() => { g.done(); vi.useRealTimers(); });

it('lists the host\'s Library for a Viewer, waiting for the first heartbeat before asking', async () => {
  g = await guest();
  const list = g.bridge.invoke('library_list', { id: room });
  await new Promise((r) => setTimeout(r, 20));
  expect(g.asked).toEqual([]);
  online();
  const ask = await g.nextAsk();
  expect(ask).toMatchObject({ ask: { op: 'list' }, recipient: 'me', private_reply: true });
  for (const part of g.answer(ask.req, { op: 'items', items: [item] })) part();
  await expect(list).resolves.toEqual([{ ...item, opens: false }]);
});

it('puts content back together from parts in any order, and passes over parts not meant for it', async () => {
  g = await guest(); online();
  const read = g.bridge.invoke('library_content', { id: room, item: item.id });
  const ask = await g.nextAsk();
  expect(ask.ask).toEqual({ op: 'get', item: item.id });
  const parts = g.answer(ask.req, { op: 'content', mime: 'text/plain' }, 'hello \u00ff\n\nbytes', 3);
  g.answer(ask.req, { op: 'content', mime: 'text/plain' }, 'for another member', 1, 'other')[0]();
  g.answer('someone-elses', { op: 'content', mime: 'text/plain' }, 'x')[0]();
  parts[2](); parts[0](); parts[0](); parts[1]();
  await expect(read).resolves.toEqual({ mime: 'text/plain', data: btoa('hello \u00ff\n\nbytes') });
});

it('joins and leaves a channel for a Viewer, whose messages the relay refuses', async () => {
  g = await guest(); online();
  g.shareChannels([{ id: 'c-eng', name: 'engineering', at: 1, joined: [] }]);
  const joined = async () => (await g.bridge.invoke<any>('guest_view')).channels?.channels[1]?.joined;
  await vi.waitFor(async () => expect(await joined()).toEqual([]));
  const change = (join: boolean) => g.bridge.invoke('guest_channel_join', { id: room, channel: 'c-eng', join });
  for (const [n, join, mine] of [[1, true, ['me']], [2, false, []]] as const) {
    const done = change(join);
    const { ask, req } = await g.nextAsk(n);
    expect(ask).toEqual({ op: 'channel', channel: 'c-eng', join });
    g.answer(req, { op: 'channel', channel: 'c-eng', joined: join })[0]();
    await done;
    expect(await joined()).toEqual(mine);
  }
  // Another channel's answer changes nothing, and an older host's own words are never shown.
  for (const [n, header, said] of [
    [3, { op: 'channel', channel: 'c-other', joined: true }, 'answered with something else'],
    [4, { op: 'items', items: [] }, 'answered with something else'],
    [5, { op: 'refused', error: 'not a Library ask: unknown variant `channel`' }, "The owner's Yoke needs an update before you can join or leave a channel."],
    [6, { op: 'refused', error: 'That channel is gone' }, 'That channel is gone.'],
  ] as const) {
    const done = expect(change(true)).rejects.toThrow(said);
    g.answer((await g.nextAsk(n)).req, header)[0]();
    await done;
  }
  g.presence('host', { host: 'online' });
  await expect(change(true)).rejects.toThrow('needs an update before you can join or leave a channel');
  online();
  const dropped = expect(change(true)).rejects.toThrow("The owner's Yoke didn't answer. It has to be open and online for this; try again.");
  await g.nextAsk(7);
  g.socket.onclose!({ code: 1006, reason: '' } as CloseEvent);
  await dropped;
  expect(await joined()).toEqual([]);
});

it('gives the host\'s refusal as a sentence', async () => {
  g = await guest(); online();
  const list = g.bridge.invoke('library_list', { id: room });
  g.answer((await g.nextAsk()).req, { op: 'refused', error: 'the Library is busy' })[0]();
  await expect(list).rejects.toThrow('the Library is busy.');
});

it('asks nothing of a host whose Yoke can\'t answer privately, or before the host lets them in', async () => {
  g = await guest();
  g.presence('host', { host: 'online' });
  await expect(g.bridge.invoke('library_list', { id: room })).rejects.toThrow('Ask the owner to update Yoke');
  g.done();
  g = await guest('viewer', false);
  await expect(g.bridge.invoke('library_list', { id: room })).rejects.toThrow('Wait for the owner to let you in first.');
  expect(g.asked).toEqual([]);
});

it('ends the wait when the host stays quiet, is offline, or the connection drops', async () => {
  g = await guest();
  const offline = expect(g.bridge.invoke('library_list', { id: room })).rejects.toThrow('has to be open and online');
  await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
  await vi.advanceTimersByTimeAsync(12_500);
  await offline;
  online();
  const quiet = expect(g.bridge.invoke('library_list', { id: room })).rejects.toThrow("didn't answer");
  await g.nextAsk();
  await vi.advanceTimersByTimeAsync(30_500);
  await quiet;
  const dropped = expect(g.bridge.invoke('library_list', { id: room })).rejects.toThrow('has to be open and online');
  await g.nextAsk(2);
  g.socket.onclose!({ code: 1006, reason: '' } as CloseEvent);
  await dropped;
});

it('reads and changes the merge queue through the same asks, and says when that Yoke is too old for it', async () => {
  g = await guest('owner'); online();
  const view = { queue: [], absent: false, failed: false, jump: null };
  const asks: [string, Record<string, unknown>, object][] = [
    ['merge_queue', {}, { op: 'queue' }],
    ['merge_queue_jump', { pr: 3 }, { op: 'queue_jump', number: 3 }],
    ['merge_queue_undo', { pr: 3 }, { op: 'queue_undo', number: 3 }],
  ];
  for (const [i, [cmd, args, op]] of asks.entries()) {
    const asked = g.bridge.invoke(cmd, { id: room, ...args });
    const ask = await g.nextAsk(i + 1);
    expect(ask.ask).toEqual(op);
    g.answer(ask.req, { op: 'queue', view })[0]();
    await expect(asked).resolves.toEqual(view);
  }
  const old = expect(g.bridge.invoke('merge_queue', { id: room })).rejects.toThrow('needs an update before it can show the merge queue');
  const ask = await g.nextAsk(4);
  g.answer(ask.req, { op: 'refused', error: 'not a Library ask: unknown variant `queue`' })[0]();
  await old;
});

it('gives an Owner the agents\' pictures the host sent, and only JPEGs', async () => {
  g = await guest('owner'); online();
  const read = g.bridge.invoke('room_pictures', { id: room, have: { birch: '1-1' } });
  const ask = await g.nextAsk();
  expect(ask.ask).toEqual({ op: 'pictures', have: { birch: '1-1' } });
  const picture = (agent: string, image: string) => ({ agent, stamp: '2-2', at: 2000, new: { words: 'The new Board', image } });
  const atlas = picture('atlas', 'data:image/jpeg;base64,/9j/4AAQ'), birch = { agent: 'birch', stamp: '1-1', at: 1000, new: null };
  const sent = [atlas, birch, picture('cedar', 'https://example.com/seen.jpg'), picture('dove', 'data:image/svg+xml;base64,PHN2Zz4=')];
  for (const part of g.answer(ask.req, { op: 'pictures' }, JSON.stringify(sent), 2)) part();
  await expect(read).resolves.toEqual([atlas, birch]);
});

it('says the owner\'s Yoke needs an update when it can\'t read an ask for pictures', async () => {
  g = await guest('owner'); online();
  const read = expect(g.bridge.invoke('room_pictures', { id: room, have: {} })).rejects.toThrow("The owner's Yoke needs an update before it can share the agents' pictures.");
  g.answer((await g.nextAsk()).req, { op: 'refused', error: 'not a Library ask: unknown variant `pictures`' })[0]();
  await read;
});

it('tells the host the project is in front, saying nothing else, and reads who checked in', async () => {
  g = await guest('owner');
  online();
  const told = g.bridge.invoke('check_in', { id: room });
  const first = await g.nextAsk();
  expect(first.ask).toEqual({ op: 'check_in' });
  g.answer(first.req, { op: 'checked_in' })[0]();
  await expect(told).resolves.toBeNull();
  const read = g.bridge.invoke('check_ins', { id: room });
  const second = await g.nextAsk(2);
  expect(second.ask).toEqual({ op: 'check_ins' });
  g.answer(second.req, { op: 'check_ins', ages: { host: null, people: { ana: 12 } } })[0]();
  await expect(read).resolves.toEqual({ host: null, people: { ana: 12 } });
  const other = expect(g.bridge.invoke('check_ins', { id: room })).rejects.toThrow("The owner's Yoke answered with something else; try again.");
  g.answer((await g.nextAsk(3)).req, { op: 'checked_in' })[0]();
  await other;
});
