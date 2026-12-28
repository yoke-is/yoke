import { IDBFactory } from 'fake-indexeddb';
import { expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { fromBase64 } from '../base64';
import { SharedCanvas, split, type Part } from '../canvas/canvasSync';
import type { Seen } from '../canvas/presence';
import { encode, open, seal } from './seal';
import { BrowserStore } from './store';
import { createGuestBridge } from './tauri';

/** No test here reaches the real server: opening a project asks it for the project list. */
const fetch = (async () => { throw new Error('offline'); }) as typeof globalThis.fetch;

const room = 'a'.repeat(32), relay = 'https://yoke.is';
const key = new Uint8Array(32);
const bead = 'yoke-7k2.6', doc = `${bead}/c1`;
const sender = 'host';
const plaintext = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const body = (type: string, id: string, value: unknown) => seal(key, 'host', type, room, id, plaintext(value));
const partBody = (part: Part, id = `${part.id}-${part.part}`) => body('yjs', id, part);
const rectangle = (id: string) => ({ id, type: 'rectangle', version: 1, versionNonce: 1, x: 0, y: 0, width: 20, height: 10 });
type WireFrame = { type: string; body: string };
type Take = { parts: Part[]; resync: boolean; cursors: Seen[] };

async function setup(keyPending = false) {
  const store = await BrowserStore.open(new IDBFactory());
  await store.signIn({ sub: 'guest', name: 'Guest', signedIn: true });
  const roomKey = keyPending ? { key: '', key_ask: encode(key), key_token: encode(key) } : { key: encode(key) };
  await store.write('guest', { room, relay, ...roomKey, name: 'Guest', member: 'm1' });
  const wire: WireFrame[] = [];
  const sockets: WebSocket[] = [];
  const bridge = createGuestBridge(store, {
    fetch, token: async () => 'access', persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000,
    socket() {
      const socket = { readyState: 1, send: (text: string) => wire.push(JSON.parse(text)), close: () => {} } as unknown as WebSocket;
      sockets.push(socket);
      return socket;
    },
  }, () => 'guest', relay, [relay]);
  const changed = vi.fn();
  const canvas = vi.fn();
  await bridge.listen('guest-changed', changed);
  await bridge.listen('guest-canvas', canvas);
  await bridge.invoke('guest_open', { room });
  const frame = (type: string, payload: string, seq?: number, from = sender) =>
    sockets.at(-1)!.onmessage!({ data: JSON.stringify({ type, from, body: payload, seq }) } as MessageEvent);
  async function hello(access = 'collaborator', admitted = true) {
    changed.mockClear();
    sockets.at(-1)!.onmessage!({ data: JSON.stringify({ type: 'hello', host: sender, member: 'm1', access, admitted }) } as MessageEvent);
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
  }
  return {
    bridge, canvas, changed, frame, hello, sockets, store, wire,
    send: (parts: Part[]) => bridge.invoke('guest_canvas_send', { id: room, parts }),
    take: () => bridge.invoke<Take>('guest_canvas_take', { id: room }),
    close: () => { bridge.dispose(); store.db.close(); },
  };
}

it('carries real host and browser Canvas edits in both directions over the guest bridge', async () => {
  const guest = await setup();
  const hostCanvas = new SharedCanvas(), guestCanvas = new SharedCanvas();
  try {
    await guest.hello();
    expect(await guest.take()).toEqual({ parts: [], resync: true, cursors: [] });
    guest.canvas.mockClear();

    hostCanvas.edit([rectangle('host-box')], {});
    const hostParts = split(doc, 'sync2', Y.encodeStateAsUpdate(hostCanvas.doc))!;
    for (const [index, part] of hostParts.entries()) guest.frame('yjs', partBody(part), index + 1);
    await vi.waitFor(() => expect(guest.canvas).toHaveBeenCalledTimes(hostParts.length));
    const received = await guest.take();
    expect(received.parts).toEqual(hostParts);
    Y.applyUpdate(guestCanvas.doc, fromBase64(received.parts.map(p => p.data).join('')));
    expect(guestCanvas.elements.get('host-box')).toMatchObject(rectangle('host-box'));

    const hostState = Y.encodeStateVector(hostCanvas.doc);
    guestCanvas.edit([rectangle('guest-box')], {});
    const guestParts = split(doc, 'update', Y.encodeStateAsUpdate(guestCanvas.doc, hostState))!;
    await guest.send(guestParts);
    const opened = guest.wire.filter(f => f.type === 'yjs').map(f => open(key, 'guest', 'yjs', room, f.body));
    const hostReceived = opened.map(p => JSON.parse(new TextDecoder().decode(p.plain)) as Part);
    expect(opened.map(p => p.id)).toEqual(guestParts.map(p => `${p.id}-${p.part}`));
    expect(hostReceived).toEqual(guestParts);
    Y.applyUpdate(hostCanvas.doc, fromBase64(hostReceived.map(p => p.data).join('')));
    expect(hostCanvas.elements.get('guest-box')).toMatchObject(rectangle('guest-box'));
    expect(await guest.take()).toEqual({ parts: [], resync: false, cursors: [] });
  } finally {
    guest.close();
    hostCanvas.doc.destroy();
    guestCanvas.doc.destroy();
  }
});

it('lets admitted Viewers discover and sync canvases without sending edits', async () => {
  const guest = await setup();
  try {
    const list = split(bead, 'list', new Uint8Array())!;
    const sync = split(doc, 'sync1', new Uint8Array([0]))!;
    const join = split(doc, 'sync2', new Uint8Array([0, 0]))!;
    const update = split(doc, 'update', new Uint8Array([0, 0]))!;
    await guest.hello('viewer', false);
    await guest.send([...list, ...sync, ...join, ...update]);
    expect(guest.wire.filter(f => f.type === 'yjs')).toEqual([]);

    await guest.hello('viewer');
    await guest.send([...list, ...sync, ...join, ...update]);
    const sent = guest.wire.filter(f => f.type === 'yjs').map(f => open(key, 'guest', 'yjs', room, f.body));
    expect(sent.map(f => JSON.parse(new TextDecoder().decode(f.plain)))).toEqual([...list, ...sync]);
  } finally { guest.close(); }
});

it('ignores foreign senders, mismatched seal ids, and replayed Canvas parts', async () => {
  const guest = await setup();
  try {
    const [part] = split(bead, 'list', plaintext(['c1']))!;
    await guest.hello();
    await guest.take();
    guest.canvas.mockClear();
    guest.changed.mockClear();

    guest.frame('yjs', partBody(part), 1, 'another-member');
    guest.frame('yjs', partBody(part, 'unrelated-0'), 2);
    guest.frame('yjs', partBody(part), 3);
    guest.frame('yjs', partBody(part), 3);
    guest.frame('event', body('event', 'e1', { text: 'Frame queue drained' }), 4);
    await vi.waitFor(async () => expect((await guest.store.rooms('guest'))[0].last_seq).toBe(4));
    expect((await guest.take()).parts).toEqual([part]);
    expect(guest.canvas).toHaveBeenCalledTimes(1);
    expect(guest.changed).toHaveBeenCalled();
  } finally { guest.close(); }
});

it('takes a Canvas part even when another tab has advanced the shared checkpoint', async () => {
  const guest = await setup();
  try {
    await guest.hello();
    await guest.take();
    guest.canvas.mockClear();

    const [saved] = await guest.store.rooms('guest');
    await guest.store.updateRoom('guest', saved, record => { record.last_seq = 41; });
    // A local send reads the newer checkpoint before this socket delivers its Canvas part.
    await guest.send(split(bead, 'list', new Uint8Array())!);
    const [part] = split(bead, 'list', plaintext(['c1']))!;
    guest.frame('yjs', partBody(part), 40);

    await vi.waitFor(() => expect(guest.canvas).toHaveBeenCalledTimes(1));
    expect((await guest.take()).parts).toEqual([part]);
    expect((await guest.store.rooms('guest'))[0].last_seq).toBe(41);
  } finally { guest.close(); }
});

it('sends cursors through presence and keeps only the latest cursor for each other member', async () => {
  const guest = await setup();
  try {
    await guest.hello();
    await guest.take();
    const cursor = { doc, x: 8, y: 20, sel: ['box'] };
    await guest.bridge.invoke('guest_canvas_cursor', { id: room, cursor });
    const [presence] = guest.wire.filter(f => f.type === 'presence' && f.body.startsWith('cursor.'));
    const sent = open(key, 'guest', 'presence', room, presence.body);
    expect(sent.id).toBe('cursor');
    expect(JSON.parse(new TextDecoder().decode(sent.plain))).toEqual(cursor);

    const last = { from: 'm2', name: 'Peer', cursor: { ...cursor, x: 9 } };
    guest.frame('presence', body('presence', 'cursor', { from: 'm2', name: 'Peer', cursor }));
    guest.frame('presence', body('presence', 'cursor', { from: 'm1', name: 'Guest', cursor }));
    guest.frame('presence', body('presence', 'cursor', last));
    guest.frame('event', body('event', 'e1', { text: 'Frame queue drained' }), 1);
    await vi.waitFor(async () => expect((await guest.store.rooms('guest'))[0].last_seq).toBe(1));
    expect((await guest.take()).cursors).toEqual([last]);
    expect((await guest.take()).cursors).toEqual([]);
  } finally { guest.close(); }
});

it('refuses malformed parts before sending any of their batch', async () => {
  const guest = await setup();
  try {
    await guest.hello();
    const [part] = split(doc, 'sync1', new Uint8Array([0]))!;
    for (const bad of [{ ...part, doc: '../unsafe' }, { ...part, parts: 10 }, { ...part, data: '----' }]) {
      await expect(guest.send([part, bad])).rejects.toBeDefined();
    }
    expect(guest.wire.filter(f => f.type === 'yjs')).toEqual([]);
  } finally { guest.close(); }
});

it('signals Canvas resync once when the relay connection returns', async () => {
  const guest = await setup();
  try {
    await guest.hello();
    expect((await guest.take()).resync).toBe(true);
    const old = guest.sockets[0];
    old.onclose!({ code: 1006, reason: '' } as CloseEvent);
    const parts = split(doc, 'sync1', new Uint8Array([0]))!;
    await guest.send(parts);
    expect(guest.wire.filter(f => f.type === 'yjs')).toEqual([]);
    await vi.waitFor(() => expect(guest.sockets).toHaveLength(2), { timeout: 3000 });
    expect((await guest.take()).resync).toBe(false);
    await guest.hello();
    expect((await guest.take()).resync).toBe(true);
    expect((await guest.take()).resync).toBe(false);
  } finally { guest.close(); }
});

it('does not import or send Canvas data before receiving the key', async () => {
  const guest = await setup(true);
  try {
    const parts = split(bead, 'list', new Uint8Array())!;
    // The relay has admitted this guest, but the separate host key is still missing.
    await guest.hello();
    await guest.send(parts);
    await guest.bridge.invoke('guest_canvas_cursor', { id: room, cursor: { doc, x: 0, y: 0, sel: [] } });
    guest.frame('yjs', partBody(parts[0]), 1);
    await guest.hello();
    expect(guest.wire.filter(f => f.type === 'yjs' || f.type === 'presence')).toEqual([]);
    expect(await guest.take()).toEqual({ parts: [], resync: false, cursors: [] });
  } finally { guest.close(); }
});
