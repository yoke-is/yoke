import { readableEvents } from './channels';
import fixture from '../../test-fixtures/guest-channels.json';
import { afterEach, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { channelOf } from '../channelsLogic';
import { SEALED_KEPT } from './channels';
import { encode, open, parseKey, seal } from './seal';
import { BrowserStore } from './store';
import { createGuestBridge } from './tauri';

/** No test here reaches the real server: opening a project asks it for the project list. */
const fetch = (async () => { throw new Error('offline'); }) as typeof globalThis.fetch;

const room = 'a'.repeat(32), relay = 'https://yoke.is', person = 'sam', { host, member } = fixture;
const key = new Uint8Array(32).fill(7);
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

/** A joined room in the web app, with the relay's side of its socket. */
async function joined({ access = 'collaborator', admitted = true, dm = true } = {}) {
  const store = await BrowserStore.open(new IDBFactory());
  await store.signIn({ sub: person, name: 'Sam', signedIn: true });
  await store.write(person, { room, relay, key: encode(key), name: 'Sam', member });
  const sent: any[] = [], clock = { now: 1_000_000 };
  const sockets: any[] = [];
  const bridge = createGuestBridge(store, { fetch, token: async () => 'test',
    socket: () => { const s = { send: (text: string) => sent.push(JSON.parse(text)), close: vi.fn(), readyState: 1 }; sockets.push(s); return s as unknown as WebSocket; },
    persist: async () => {}, changed: () => {}, stale: () => {}, now: () => clock.now }, () => person, relay, [relay]);
  cleanups.push(() => { bridge.dispose(); store.db.close(); });
  await bridge.invoke('guest_open', { room });
  let seq = 0;
  const deliver = (frame: object) => sockets.at(-1).onmessage({ data: JSON.stringify(frame) });
  const settled = async () => { const last = seq; await vi.waitFor(async () => expect((await store.rooms(person))[0].last_seq ?? 0).toBe(last)); };
  const hello = (over = {}) => deliver({ type: 'hello', host, member, admitted, access, dm, ...over });
  const frame = (type: string, id: string, plain: unknown, under: Uint8Array = key, from = host) =>
    deliver({ type, from, seq: ++seq, body: seal(under, 'host', type, room, id, bytes(plain)) });
  hello();
  await vi.waitFor(async () => expect(await bridge.invoke('guest_view')).toMatchObject({ connected: true, admitted }));
  const view = () => bridge.invoke<any>('guest_view');
  const thread = async () => (await bridge.invoke<any[]>('chat_history', { id: room }));
  const said = () => sent.filter(f => f.type === 'dm');
  return { bridge, store, sent, sockets, clock, hello, frame, settled, view, thread, said };
}
const step = (n: number) => fixture.steps[n];
function play(g: Awaited<ReturnType<typeof joined>>, n: number) {
  for (const f of step(n).frames as { type: string; id: string; key?: string; plain: unknown }[]) g.frame(f.type, f.id, f.plain, f.key ? parseKey(f.key)! : key);
  return g.settled();
}

it('shows the channels and the thread the Mac app shows for the same frames', async () => {
  const g = await joined();
  for (const [n, { name, channels, thread }] of fixture.steps.entries()) {
    await play(g, n);
    expect((await g.view()).channels, name).toEqual(channels);
    expect((await g.thread()).map(e => e.id), name).toEqual(thread);
  }
  // The window is handed neither the channels' keys nor the messages it can't open.
  const shown = JSON.stringify([await g.view(), await g.thread()]);
  for (const secret of ['channel_keys', 'sealed', 'AQEBAQEB', 'AgICAgIC']) expect(shown).not.toContain(secret);
  expect((await g.thread())[1]).not.toHaveProperty('channel');
});

it("shows an agent's post in the channel it names, in General when it names none, and not at all once they can't read that channel", async () => {
  const g = await joined();
  await play(g, 1);
  const post = (id: string, more = {}) => ({ type: 'posted', id, at: 1, file: `${id}.md`, text: id, ...more });
  g.frame('event', 'e6', post('p-launch', { channel: 'c-launch' }));
  g.frame('channel', 'e7', post('p-plans'), parseKey(step(1).frames[1].key!)!);
  g.frame('event', 'e8', post('p-general'));
  await g.settled();
  const posts = async () => {
    const { channels } = await g.view(), thread = await g.thread();
    return Object.fromEntries(thread.filter(e => e.type === 'posted').map(e => [e.id, channelOf(e as { id: string }, channels)]));
  };
  expect(await posts()).toEqual({ 'p-launch': 'c-launch', 'p-plans': 'c-plans', 'p-general': 'general' });
  // Out of Plans: a post there is left out as a message there is, rather than shown in General.
  await play(g, 2);
  expect(await posts()).toEqual({ 'p-launch': 'c-launch', 'p-general': 'general' });
});

it('sends a message in the channel it names, and refuses one they were not told of', async () => {
  const g = await joined();
  await play(g, 0); await play(g, 1);
  const send = (text: string, more: object) => g.bridge.invoke('chat_send', { id: room, text, ...more });
  await send('for launch', { channel: 'c-launch' });
  await send('plans', { channel: 'c-plans', cook: 'app' });
  await send('to all', { channel: 'general' });
  const bodies = g.sent.filter(f => f.type === 'send').map(f => JSON.parse(new TextDecoder().decode(open(key, 'guest', 'send', room, f.body).plain)));
  expect(bodies).toEqual([{ text: 'for launch', channel: 'c-launch' }, { text: 'plans', cook: 'app', channel: 'c-plans' }, { text: 'to all' }]);
  expect((await g.view()).outbox.map((p: any) => p.channel)).toEqual(['c-launch', 'c-plans', undefined]);
  await expect(send('hi', { channel: 'c-hiring' })).rejects.toThrow('That channel is gone');
  for (const cook of [undefined, 'sous', 'rev']) await expect(send('hi', { channel: 'c-plans', cook })).rejects.toThrow('Only @app can be asked in Plans.');
  expect((await g.view()).outbox).toHaveLength(3);
  // Back in a private channel, the message leaves the outbox.
  const { id } = (await g.view()).outbox[1];
  g.frame('ack', id, { id, ack: { status: 'sent', message: 's9' } });
  g.frame('channel', 'e9', { type: 'sent', id: 's9', text: 'plans' }, parseKey(step(1).frames[1].key!)!);
  await g.settled();
  const now = await g.view();
  expect(now.outbox.map((p: any) => p.text)).toEqual(['for launch', 'to all']);
  expect(now.channels.placed.s9).toBe('c-plans');
});

it('takes channels only from the host, whole and addressed to this person', async () => {
  const g = await joined();
  const good = step(1).frames[0].plain as any;
  g.frame('dm', 'dk-1', good, key, 'm2');
  g.frame('dm', 'dk-2', { ...good, from: 'm2' });
  g.frame('dm', 'dk-3', { ...good, to: 'm2' });
  g.frame('dm', 'dk-4', { ...good, keys: { 'c-plans': ['short'] } });
  g.frame('dm', 'dk-5', { ...good, shared: { channels: [{ id: 1 }] } });
  g.frame('dm', 'dm-6', { kind: 'message', id: 'dm-6', from: host, to: member, text: 'hi', at: 1 });
  g.frame('event', 'e1', { type: 'sent', id: 's1', text: 'hello' });
  await g.settled();
  expect(await g.view()).toMatchObject({ channels: null, problem: null });
  g.frame('dm', 'dk-7', good); await g.settled();
  expect((await g.view()).channels.channels).toHaveLength(3);
  // An older host hands keys and no list: the thread is whole again and there is no panel.
  const { shared: _, ...older } = good;
  g.frame('dm', 'dk-8', older); await g.settled();
  expect((await g.view()).channels).toBeNull();
});

it('keeps only the newest messages it has no key for', async () => {
  const g = await joined();
  for (let n = 1; n <= SEALED_KEPT + 5; n++) g.frame('channel', `e${n}`, { type: 'sent', id: `s${n}` }, new Uint8Array(32).fill(9));
  await g.settled();
  const { sealed } = (await g.store.rooms(person))[0];
  expect(sealed).toHaveLength(SEALED_KEPT);
  expect(sealed![0]).toMatch(/^e6\./);
});

it('tells the host it reads private channels: once admitted, every six hours, and again after a lost connection', async () => {
  const g = await joined();
  await vi.waitFor(() => expect(g.said()).toHaveLength(1));
  const [word] = g.said();
  expect(word).toMatchObject({ v: 1, to: host });
  const { id, plain } = open(key, 'guest', 'dm', room, word.body);
  expect(id).toMatch(/^dc-/);
  expect(JSON.parse(new TextDecoder().decode(plain))).toEqual({ kind: 'reads', from: member, to: host, browser: true });
  // Each hello is followed by a message that has to arrive, so a second word would have been said by then.
  let n = 0;
  const after = async (count: number) => { g.hello(); g.frame('event', `e${++n}`, { type: 'sent', id: `s${n}` }); await g.settled(); expect(g.said()).toHaveLength(count); };
  await after(1);
  g.clock.now += 6 * 60 * 60 * 1000; await after(2);
  // The connection ended seconds later, so the word may be lost with it.
  const before = g.sockets.length;
  g.clock.now += 5000; g.sockets.at(-1).onclose({ code: 1006, reason: '' });
  await vi.waitFor(() => expect(g.sockets.length).toBe(before + 1), { timeout: 4000 });
  await after(3);
  await after(3);
});

it.each([{ admitted: false }, { dm: false }])('says nothing to a host who has not let them in, or over a relay that cannot carry it: %o', async (over) => {
  const g = await joined(over);
  g.frame('event', 'e1', { type: 'sent', id: 's1' }); await g.settled();
  expect(g.said()).toEqual([]);
});
it("shows no Help ticket's link, in General or a channel", () => {
  const line = { type: 'bot', id: 'm1', alias: 'help', role: 'bot', text: 'Filed. Your ticket is at https://yoke.is/support/t/#0123456789abcdef.' };
  const shown = readableEvents({ events: { e1: line, e2: { ...line, channel: 'c1' } } } as never);
  expect(shown.map(e => e.text)).toEqual(Array(2).fill('Filed. Your ticket is at a private link.'));
});
