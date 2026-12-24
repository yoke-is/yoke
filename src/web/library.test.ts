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
  const bridge = createGuestBridge(store, { fetch, token: async () => 'test', socket: () => socket,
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
  return { bridge, store, socket, presence, answer, asked, nextAsk, done: () => { bridge.dispose(); store.db.close(); } };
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

it('reads what Memory found for a Viewer, and says when the host\'s Yoke is too old to answer them', async () => {
  g = await guest(); online();
  const find = { id: 'f1', kind: 'decision', title: null, text: 'Ship at 5%', speaker: { key: 'person:Ana', name: 'Ana' }, at: 5, turn_ids: ['sent-m1'], message: 'm1' };
  const read = g.bridge.invoke('room_memory', { id: room });
  const ask = await g.nextAsk();
  expect(ask).toMatchObject({ ask: { op: 'memory' }, recipient: 'me', private_reply: true });
  g.answer(ask.req, { op: 'memory', moments: [find] })[0]();
  await expect(read).resolves.toEqual({ state: 'ready', moments: [find], feedback: [], missing: [], reading: false, notice: null });
  const answers: [object, string][] = [
    [{ op: 'refused', error: "Only an Owner the host let in can open the project's Memory" }, "The host's Yoke needs an update before it can share the project's Memory."],
    [{ op: 'refused', error: 'not a Library ask: unknown variant' }, "The host's Yoke needs an update before it can share the project's Memory."],
    [{ op: 'refused', error: "The host hasn't turned on Memory for this project" }, "The host hasn't turned on Memory for this project."],
    [{ op: 'items', items: [] }, "The host's Yoke answered with something else; try again."],
  ];
  for (const [n, [header, said]] of answers.entries()) {
    const refused = expect(g.bridge.invoke('room_memory', { id: room })).rejects.toThrow(said);
    g.answer((await g.nextAsk(n + 2)).req, header)[0]();
    await refused;
  }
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
  await expect(g.bridge.invoke('library_list', { id: room })).rejects.toThrow('Ask the host to update Yoke');
  g.done();
  g = await guest('viewer', false);
  await expect(g.bridge.invoke('library_list', { id: room })).rejects.toThrow('Wait for the host to let you in first.');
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
