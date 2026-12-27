import calls from '../../test-fixtures/calls.json';
import links from '../../test-fixtures/guest-links.json';
import { describe, it, expect, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { BrowserStore } from './store';
import { GuestRoom, parseLink, takeFragment } from './guest';
import { encode, open, parseKey, seal } from './seal';
import { askBody } from './keywrap';
import wrapped from '../../test-fixtures/key-wrap.json';
const key = new Uint8Array(32), room = 'a'.repeat(32), relay = 'https://yoke.is';
it('validates relay before sending credentials and strips fragments synchronously', () => {
  const link = `${relay}/join/${room}#k=${encode(key)}&i=secret`;
  expect(parseLink(link, relay, [relay]).room).toBe(room);
  expect(parseLink(link.replace('#', '///#'), relay, [relay]).room).toBe(room);
  expect(() => parseLink(link.replace('yoke.is', 'evil.example'), relay, [relay])).toThrow('untrusted');
  let clean = ''; expect(takeFragment({ href: link, hash: '#secret' }, { replaceState: (_s, _t, url) => { clean = String(url); } })).toBe(link); expect(clean).not.toContain('#');
});
it('trusts only hello host, deduplicates replay, persists outbox and rejects Viewer sends', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const record = { room, relay, key: encode(key), name: 'A', member: 'm' };
  const env = { fetch, token: async () => 'test', socket: () => { throw Error('unused'); }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 };
  const g = new GuestRoom(store, 'A', record, env);
  await store.write('A', g.record);
  await g.onFrame({ type: 'hello', host: 'host-id', member: 'm', admitted: false, access: 'collaborator' });
  await g.send('held'); expect((await store.rooms('A'))[0].outbox).toHaveLength(1);
  const body = seal(key, 'host', 'event', room, 'e1', new TextEncoder().encode(JSON.stringify({ text: 'hello' })));
  await g.onFrame({ type: 'event', from: 'other', body, seq: 1 }); expect(g.record.events).toBeUndefined();
  await g.onFrame({ type: 'event', from: 'host-id', body, seq: 1 }); await g.onFrame({ type: 'event', from: 'host-id', body, seq: 1 }); expect(Object.keys(g.record.events!)).toEqual(['e1']);
  await g.onFrame({ type: 'hello', host: 'host-id', member: 'm', admitted: true, access: 'viewer' }); await expect(g.send('no')).rejects.toThrow('Viewers');
});

it('keeps another tab’s queued message when a stale socket receives a host event', async () => {
  const store = await BrowserStore.open(new IDBFactory());
  await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const record = { room, relay, key: encode(key), name: 'A', member: 'm', admitted: true, access: 'collaborator' };
  await store.write('A', record);
  const env = { fetch, token: async () => 'test', socket: () => { throw Error('unused'); }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 };
  const [first, second] = (await Promise.all([store.rooms('A'), store.rooms('A')])).map(([saved]) => new GuestRoom(store, 'A', saved, env));
  await second.onFrame({ type: 'hello', host: 'host-id', member: 'm', admitted: true, access: 'collaborator' });
  await first.send('Queued from the first tab');
  const body = seal(key, 'host', 'event', room, 'e1', new TextEncoder().encode(JSON.stringify({ text: 'Host update' })));
  await second.onFrame({ type: 'event', from: 'host-id', body, seq: 1 });
  expect((await store.rooms('A'))[0]).toMatchObject({ events: { e1: { text: 'Host update' } }, outbox: [{ text: 'Queued from the first tab' }] });
  first.stop(); second.stop();
});

it('does not restore a forgotten room when a stale socket receives a host event', async () => {
  const store = await BrowserStore.open(new IDBFactory());
  await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const record = { room, relay, key: encode(key), name: 'A', member: 'm' };
  await store.write('A', record);
  const stale = vi.fn();
  const guest = new GuestRoom(store, 'A', record, { fetch, token: async () => 'test', socket: () => { throw Error('unused'); }, persist: async () => {}, changed: () => {}, stale, now: () => 1000 });
  await guest.onFrame({ type: 'hello', host: 'host-id', member: 'm', admitted: true, access: 'collaborator' });
  await store.write('A', room);
  const body = seal(key, 'host', 'event', room, 'e1', new TextEncoder().encode(JSON.stringify({ text: 'After leaving' })));
  await guest.onFrame({ type: 'event', from: 'host-id', body, seq: 1 });
  expect(await store.rooms('A')).toEqual([]);
  expect(stale).not.toHaveBeenCalled();
  guest.stop();
});

it('finishes pending rooms on hello without redeeming and retains network failures', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  let calls = 0;
  const pending = { room, relay, key: encode(key), name: 'A', secret: 'invite' };
  const env = { fetch: (async () => { calls++; throw new Error('offline'); }) as typeof fetch, token: async () => 'test', socket: () => { throw Error('unused'); }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 };
  await store.write('A', pending);
  const g = new GuestRoom(store, 'A', { ...pending }, env);
  await g.onFrame({ type: 'hello', host: 'h', member: 'm', admitted: true, access: 'collaborator' });
  expect(calls).toBe(0); expect((await store.rooms('A'))[0].secret).toBeUndefined();
  await store.write('A', pending);
  const retry = new GuestRoom(store, 'A', { ...pending }, env); await retry.closed(4003);
  expect(calls).toBe(1); expect((await store.rooms('A'))[0].secret).toBe('invite');
});

for (const status of [403, 410]) it(`deletes pending key and secret only after terminal redeem ${status}`, async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const pending = { room, relay, key: encode(key), name: 'A', secret: 'invite' }; await store.write('A', pending);
  const g = new GuestRoom(store, 'A', pending, { fetch: (async () => new Response('{}', { status })) as typeof fetch, token: async () => 'test', socket: () => { throw Error('unused'); }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 });
  await g.closed(4003); expect(await store.rooms('A')).toEqual([]);
});
for (const code of [4005, 4004, 4003, 4001]) it(`ends joined rooms on ${code}`, async () => {
  const store = await BrowserStore.open(new IDBFactory());
  const g = new GuestRoom(store, 'A', { room, relay, key: encode(key), name: 'A', member: 'm' }, { fetch, token: async () => 'test', socket: () => { throw Error('unused'); }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 });
  await g.closed(code, 'unauthorized'); expect(g.removed).toBe(true); expect(g.deleted).toBe(code === 4005); expect(g.left_org).toBe(code === 4004);
});

it.each([{ status: 'sent' }, { status: 'failed', error: "app isn't an agent in this project any more." }])('resends an addressed message after Admit and stops after $status', async (ack) => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const wire: any[] = [];
  const socket = { send: (text: string) => wire.push(JSON.parse(text)), close: () => {}, onopen: null, onmessage: null, onclose: null } as unknown as WebSocket;
  const g = new GuestRoom(store, 'A', { room, relay, key: encode(key), name: 'A', member: 'm', last_seq: 7 }, { fetch, token: async () => 'test-access', socket: () => socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 });
  await store.write('A', g.record); await g.connect(); socket.onopen!({} as Event); expect(wire[0]).toEqual({ type: 'auth', token: 'test-access', since: 7 });
  await g.onFrame({ type: 'hello', host: 'h', member: 'm', admitted: false, access: 'collaborator' });
  const id = await g.send('@app review the chart', undefined, 'app'); expect(wire.filter(f => f.type === 'send')).toHaveLength(1);
  await g.onFrame({ type: 'hello', host: 'h', member: 'm', admitted: true, access: 'collaborator' }); expect(wire.filter(f => f.type === 'send')).toHaveLength(2);
  for (const frame of wire.filter(f => f.type === 'send')) {
    const decoded = open(key, 'guest', 'send', room, frame.body);
    expect(decoded.id).toBe(id);
    expect(JSON.parse(new TextDecoder().decode(decoded.plain))).toEqual({ text: '@app review the chart', cook: 'app' });
  }
  const body = seal(key, 'host', 'ack', room, id, new TextEncoder().encode(JSON.stringify({ id, ack })));
  await g.onFrame({ type: 'ack', from: 'h', body, seq: 8 });
  expect((await store.rooms('A'))[0].outbox![0].ack).toEqual(ack);
  await g.onFrame({ type: 'hello', host: 'h', member: 'm', admitted: true, access: 'collaborator' });
  expect(wire.filter(f => f.type === 'send')).toHaveLength(2);
  g.stop();
});
describe('cancelling a message that waits', () => {
  const said = (id: string, ack: object) => seal(key, 'host', 'ack', room, id, new TextEncoder().encode(JSON.stringify({ id, ack })));
  async function waiting(beat: object | null = { withdrawals: true }) {
    const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
    const wire: { id: string; body: unknown }[] = [];
    const open_ = async (record: any) => {
      const socket = { send: (text: string) => { const f = JSON.parse(text); if (f.type === 'send') { const o = open(key, 'guest', 'send', room, f.body); wire.push({ id: o.id, body: JSON.parse(new TextDecoder().decode(o.plain)) }); } }, close: () => {}, onopen: null, onmessage: null, onclose: null, readyState: 1 } as unknown as WebSocket;
      const g = new GuestRoom(store, 'A', record, { fetch, token: async () => 'test-access', socket: () => socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 });
      await g.connect(); socket.onopen!({} as Event);
      await g.onFrame({ type: 'hello', host: 'h', member: 'm', admitted: true, access: 'collaborator' });
      return g;
    };
    const record = { room, relay, key: encode(key), name: 'A', member: 'm' };
    await store.write('A', record);
    const g = await open_(record);
    if (beat) await g.onFrame({ type: 'presence', from: 'h', body: seal(key, 'host', 'presence', room, 'host', new TextEncoder().encode(JSON.stringify(beat))) });
    const id = await g.send('take it down');
    return { store, wire, g, id, reload: async () => { g.stop(); wire.length = 0; return open_((await store.rooms('A'))[0]); } };
  }

  it('sends a withdrawal in its place, also after a reload, until the host answers', async () => {
    const t = await waiting();
    await t.g.cancel(t.id); await t.g.cancel(t.id);
    const w = t.g.view().outbox[0].withdraw!;
    expect(t.wire).toEqual([{ id: t.id, body: { text: 'take it down' } }, { id: w, body: { withdraw: t.id } }]);
    const g = await t.reload();
    expect(t.wire).toEqual([{ id: w, body: { withdraw: t.id } }]);
    await g.onFrame({ type: 'ack', from: 'h', seq: 1, body: said(t.id, { status: 'refused', error: 'you cancelled it' }) });
    await g.onFrame({ type: 'ack', from: 'h', seq: 2, body: said(w, { status: 'refused', error: 'you cancelled it' }) });
    expect((await t.store.rooms('A'))[0].outbox).toEqual([]);
    g.stop();
  });

  it('keeps one the host could not cancel, with why, until it is dismissed', async () => {
    const t = await waiting();
    await t.g.cancel(t.id);
    const w = t.g.view().outbox[0].withdraw!;
    await t.g.onFrame({ type: 'ack', from: 'h', seq: 1, body: said(t.id, { status: 'sent', message: 'T1' }) });
    await t.g.onFrame({ type: 'event', from: 'h', seq: 2, body: seal(key, 'host', 'event', room, 'e1', new TextEncoder().encode(JSON.stringify({ type: 'sent', id: 'T1' }))) });
    expect(t.g.view().outbox).toHaveLength(1);
    await t.g.onFrame({ type: 'ack', from: 'h', seq: 3, body: said(w, { status: 'refused', error: 'an agent answered it' }) });
    expect(t.g.view().outbox[0]).toMatchObject({ not_withdrawn: 'an agent answered it', ack: { status: 'sent' } });
    expect(t.g.view().outbox[0].withdraw).toBeUndefined();
    await t.g.dismiss(t.id);
    expect(t.g.view().outbox).toEqual([]);
    t.g.stop();
  });

  it('queues a cancel before the host was ever heard, and says so if they turn out too old', async () => {
    const t = await waiting(null);
    await t.g.cancel(t.id);
    const w = t.g.view().outbox[0].withdraw!;
    expect(t.wire).toEqual([{ id: t.id, body: { text: 'take it down' } }, { id: w, body: { withdraw: t.id } }]);
    await t.g.onFrame({ type: 'ack', from: 'h', seq: 1, body: said(t.id, { status: 'sent', message: 'T1' }) });
    await t.g.onFrame({ type: 'ack', from: 'h', seq: 2, body: said(w, { status: 'refused', error: 'not a message: unknown field `withdraw`' }) });
    expect(t.g.view().outbox[0]).toMatchObject({ not_withdrawn: "The project owner's Yoke is too old to cancel a message sent from a browser. Ask them to update it.", ack: { status: 'sent' } });
    t.g.stop();
  });

  it('refuses when the host is too old for it, and the message still goes', async () => {
    const t = await waiting({ host: 'online' });
    await expect(t.g.cancel(t.id)).rejects.toThrow("The project owner's Yoke is too old to cancel a message sent from a browser. Ask them to update it.");
    const g = await t.reload();
    expect(t.wire).toEqual([{ id: t.id, body: { text: 'take it down' } }]);
    g.stop();
  });
});

it('tells the host it came on each connection once let in, sealed with the room key for the host alone', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const wire: any[] = [];
  const socket = { send: (text: string) => wire.push(JSON.parse(text)), close: () => {}, onopen: null, onmessage: null, onclose: null, readyState: 1 } as unknown as WebSocket;
  const g = new GuestRoom(store, 'A', { room, relay, key: encode(key), name: 'A', member: 'm' }, { fetch, token: async () => 'test-access', socket: () => socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 });
  await store.write('A', g.record); await g.connect(); socket.onopen!({} as Event);
  const here = () => wire.filter(f => f.type === 'presence');
  await g.onFrame({ type: 'hello', host: 'h', member: 'm', admitted: false, access: 'viewer' });
  expect(here()).toHaveLength(0);
  await g.onFrame({ type: 'hello', host: 'h', member: 'm', admitted: true, access: 'viewer' });
  expect(here()).toHaveLength(1);
  // The relay passes a guest's presence starting with this to the host alone.
  expect(here()[0].body.startsWith('lib-here.')).toBe(true);
  expect(open(key, 'guest', 'presence', room, here()[0].body).id).toBe('lib-here');
  await g.onFrame({ type: 'hello', host: 'h', member: 'm', admitted: true, access: 'viewer' });
  expect(here()).toHaveLength(2);
  // Not on a socket still opening: the relay hasn't heard who it is yet.
  (socket as any).readyState = 0;
  await g.onFrame({ type: 'hello', host: 'h', member: 'm', admitted: true, access: 'viewer' });
  expect(here()).toHaveLength(2);
  g.stop();
});
it('reads a single-use invite that carries a one-time token in place of the room key', () => {
  const token = encode(new Uint8Array(32).fill(7));
  expect(parseLink(`${relay}/join/${room}#i=abc&w=${token}`, relay, [relay])).toEqual({ room, relay, key: '', secret: 'abc', key_token: token });
  // A link with both reads its room key, as the Mac app does.
  expect(parseLink(`${relay}/join/${room}#k=${encode(key)}&i=abc&w=${token}`, relay, [relay])).toEqual({ room, relay, key: encode(key), secret: 'abc' });
  expect(() => parseLink(`${relay}/join/${room}#i=abc&w=short`, relay, [relay])).toThrow('damaged');
});
it('keeps the project name and trusted relay with a single-use invite', () => {
  const transport = 'https://relay-staging.yoke.is';
  const token = encode(new Uint8Array(32).fill(7));
  const invite = `${relay}/join/${room}#i=abc&w=${token}&relay=${transport}&n=Browser%20project`;
  expect(parseLink(invite, relay, [relay, transport], true)).toEqual({
    room, relay: transport, key: '', secret: 'abc', key_token: token, projectName: 'Browser project',
  });
  expect(() => parseLink(invite, relay, [relay], true)).toThrow('untrusted');
});
it('reads a pasted readable invite using the fragment project name', () => {
  const frag = `k=${encode(key)}&i=secret&n=Actual%20project`;
  const invite = `${relay}/join/caf%C3%A9-tools/viewer/${room}#${frag}`;
  expect(parseLink(invite, relay, [relay])).toEqual({
    room, relay, key: encode(key), secret: 'secret', projectName: 'Actual project',
  });
  expect(() => parseLink(invite.replace('caf%C3%A9-tools', 'encoded%2Fpath'), relay, [relay])).toThrow('Yoke invite link');
});
it('reads the project and transport from a compact pasted invite', () => {
  const staging = 'https://relay-staging.yoke.is';
  const invite = `${relay}/join/caf%C3%A9-tools/editor/${room}#k=${encode(key)}&i=secret`;
  expect(parseLink(invite, relay, [relay])).toEqual({
    room, relay, key: encode(key), secret: 'secret', projectName: 'café tools',
  });
  expect(parseLink(`${invite}&relay=${staging}`, relay, [relay, staging]).relay).toBe(staging);
});
it('asks the host for the room key, waits for it, then opens what came meanwhile', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const roomKey = parseKey(wrapped.key)!;
  const sockets: { wire: any[]; socket: WebSocket }[] = [];
  const g = new GuestRoom(store, 'A', { room: wrapped.room, relay, key: '', key_token: wrapped.token, key_ask: wrapped.secret, name: 'A', member: wrapped.member, last_seq: 3 }, { fetch, token: async () => 'test', socket: () => {
    const wire: any[] = [];
    const socket = { send: (text: string) => wire.push(JSON.parse(text)), close: () => { socket.onclose?.({ code: 1000, reason: '' } as CloseEvent); }, onopen: null, onmessage: null, onclose: null } as unknown as WebSocket;
    sockets.push({ wire, socket }); return socket;
  }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 });
  await store.write('A', g.record); await g.connect(); sockets[0].socket.onopen!({} as Event);
  await g.onFrame({ type: 'hello', host: 'h', member: wrapped.member, admitted: true, access: 'collaborator' });
  // Only the ask goes, in the shape the relay lets through, and nothing reads as let in yet.
  expect(sockets[0].wire.filter(f => f.type === 'send')).toEqual([{ v: 1, type: 'send', body: askBody(wrapped.secret, wrapped.token, wrapped.room, wrapped.member) }]);
  expect(g.view().admitted).toBe(false); expect(g.view()).not.toHaveProperty('key_ask');
  await expect(g.send('hi')).rejects.toThrow('Wait for the owner to let you in first.');
  const said = seal(roomKey, 'host', 'event', wrapped.room, 'e1', new TextEncoder().encode(JSON.stringify({ text: 'hello' })));
  await g.onFrame({ type: 'event', from: 'h', body: said, seq: 4 });
  expect(g.record.events).toBeUndefined(); expect(g.record.last_seq).toBe(3); expect(g.problem).toBeNull();
  // Someone else's wrap, or one the relay made up, is passed over.
  await g.onFrame({ type: 'ack', from: 'h', body: 'keywrap.k1.eyJ0byI6InNvbWVvbmUgZWxzZSJ9', seq: 5 });
  expect(g.waiting()).toBe(true);
  await g.onFrame({ type: 'ack', from: 'h', body: wrapped.body, seq: 5 });
  expect(g.waiting()).toBe(false); expect(g.record.key).toBe(wrapped.key);
  const saved = (await store.rooms('A'))[0];
  expect(saved.key).toBe(wrapped.key); expect(saved.key_ask).toBeUndefined(); expect(saved.key_token).toBeUndefined();
  // The socket comes back at once from where the guest was, and what came meanwhile opens.
  await vi.waitFor(() => expect(sockets).toHaveLength(2));
  sockets[1].socket.onopen!({} as Event); expect(sockets[1].wire[0]).toEqual({ type: 'auth', token: 'test', since: 3 });
  await g.onFrame({ type: 'hello', host: 'h', member: wrapped.member, admitted: true, access: 'collaborator' });
  expect(sockets[1].wire.filter(f => f.type === 'send')).toEqual([]);
  await g.onFrame({ type: 'event', from: 'h', body: said, seq: 4 });
  expect(Object.keys(g.record.events!)).toEqual(['e1']); expect(g.view().admitted).toBe(true);
  g.stop();
});
it('drops what the old socket still had queued behind the key, and asks once per page', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const roomKey = parseKey(wrapped.key)!;
  const sockets: { wire: any[]; socket: WebSocket }[] = [];
  const g = new GuestRoom(store, 'A', { room: wrapped.room, relay, key: '', key_token: wrapped.token, key_ask: wrapped.secret, name: 'A', member: wrapped.member, last_seq: 3 }, { fetch, token: async () => 'test', socket: () => {
    const wire: any[] = [];
    const socket = { send: (text: string) => wire.push(JSON.parse(text)), close: () => { socket.onclose?.({ code: 1000, reason: '' } as CloseEvent); }, onopen: null, onmessage: null, onclose: null } as unknown as WebSocket;
    sockets.push({ wire, socket }); return socket;
  }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 });
  await store.write('A', g.record); await g.connect();
  const hear = (i: number, f: object) => sockets[i].socket.onmessage!({ data: JSON.stringify(f) } as MessageEvent);
  const sealed = (type: string, id: string, value: unknown) => seal(roomKey, 'host', type, wrapped.room, id, new TextEncoder().encode(JSON.stringify(value)));
  hear(0, { type: 'hello', host: 'h', member: wrapped.member, admitted: true, access: 'collaborator' });
  hear(0, { type: 'event', from: 'h', body: sealed('event', 'e1', { text: 'hello' }), seq: 4 });
  hear(0, { type: 'ack', from: 'h', body: wrapped.body, seq: 5 });
  hear(0, { type: 'agents', from: 'h', body: sealed('agents', 'a6', { agents: [] }), seq: 6 });
  await vi.waitFor(() => expect(sockets).toHaveLength(2));
  await g.onFrame({ type: 'hello', host: 'h', member: wrapped.member, admitted: true, access: 'collaborator' });
  expect(g.record.last_seq).toBe(3); expect(g.record.agents).toBeUndefined();
  sockets[1].socket.onopen!({} as Event); expect(sockets[1].wire[0]).toEqual({ type: 'auth', token: 'test', since: 3 });
  expect(sockets[0].wire.filter(f => f.type === 'send')).toHaveLength(1);
  // The replay: what waited opens, and the wrap, now someone else's business, is stepped past.
  hear(1, { type: 'event', from: 'h', body: sealed('event', 'e1', { text: 'hello' }), seq: 4 });
  hear(1, { type: 'ack', from: 'h', body: wrapped.body, seq: 5 });
  await vi.waitFor(() => expect(g.record.last_seq).toBe(5));
  expect(Object.keys(g.record.events!)).toEqual(['e1']);
  g.stop();
});
it('asks for the key again only every two hours, however often the socket comes back', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const wire: any[] = [];
  let now = 1000;
  const socket = { send: (text: string) => wire.push(JSON.parse(text)), close: () => {}, onopen: null, onmessage: null, onclose: null } as unknown as WebSocket;
  const g = new GuestRoom(store, 'A', { room: wrapped.room, relay, key: '', key_token: wrapped.token, key_ask: wrapped.secret, name: 'A', member: wrapped.member }, { fetch, token: async () => 'test', socket: () => socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => now });
  await store.write('A', g.record);
  await g.connect();
  const hello = () => g.onFrame({ type: 'hello', host: 'h', member: wrapped.member, admitted: false, access: 'viewer' });
  for (let i = 0; i < 3; i++) { await hello(); now += 60_000; }
  expect(wire.filter(f => f.type === 'send')).toHaveLength(1);
  // A reload doesn't ask sooner: when it last asked is kept with the room.
  const reloaded = new GuestRoom(store, 'A', (await store.rooms('A'))[0], { fetch, token: async () => 'test', socket: () => socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => now });
  await reloaded.connect(); await reloaded.onFrame({ type: 'hello', host: 'h', member: wrapped.member, admitted: false, access: 'viewer' }); reloaded.stop();
  expect(wire.filter(f => f.type === 'send')).toHaveLength(1);
  // One lost on the way, or let go by the relay after a day, is made good later.
  now = 1000 + 2 * 60 * 60 * 1000; await hello();
  expect(wire.filter(f => f.type === 'send')).toHaveLength(2);
  // A clock set back doesn't silence it.
  now = 500; await hello();
  expect(wire.filter(f => f.type === 'send')).toHaveLength(3);
  // The host still shows as there while the guest waits.
  await g.onFrame({ type: 'presence', from: 'h', body: 'p1.v2.unreadable', seq: 9 });
  expect(g.view().host_online).toBe(true); expect(g.record.last_seq).toBeUndefined();
  g.stop();
});
it('asks again from the heartbeat when a guest the relay let in hears the host but no key', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const wire: any[] = []; let now = 1000;
  const socket = { send: (text: string) => wire.push(JSON.parse(text)), close: () => {}, onopen: null, onmessage: null, onclose: null } as unknown as WebSocket;
  const g = new GuestRoom(store, 'A', { room: wrapped.room, relay, key: '', key_token: wrapped.token, key_ask: wrapped.secret, name: 'A', member: wrapped.member }, { fetch, token: async () => 'test', socket: () => socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => now });
  try {
    await store.write('A', g.record); await g.connect();
    socket.onmessage!({ data: JSON.stringify({ type: 'hello', host: 'h', member: wrapped.member, admitted: true, access: 'collaborator' }) } as MessageEvent);
    await vi.waitFor(() => expect(wire.filter(f => f.type === 'send')).toHaveLength(1));
    now += 2 * 60 * 60 * 1000;
    socket.onmessage!({ data: JSON.stringify({ type: 'presence', from: 'h', body: 'p1.v2.x', seq: 9 }) } as MessageEvent);
    await vi.advanceTimersByTimeAsync(20000);
    await vi.waitFor(() => expect(wire.filter(f => f.type === 'send')).toHaveLength(2));
  } finally { g.stop(); vi.useRealTimers(); }
});
it("signals a stale browser, without an unhandled rejection, when the heartbeat's ask can't be saved", async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const wire: any[] = []; let now = 1000, stale = 0;
  const socket = { send: (text: string) => wire.push(JSON.parse(text)), close: () => {}, onopen: null, onmessage: null, onclose: null } as unknown as WebSocket;
  const g = new GuestRoom(store, 'A', { room: wrapped.room, relay, key: '', key_token: wrapped.token, key_ask: wrapped.secret, name: 'A', member: wrapped.member }, { fetch, token: async () => 'test', socket: () => socket, persist: async () => {}, changed: () => {}, stale: () => { stale++; }, now: () => now });
  const unhandled: unknown[] = []; const note = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', note);
  try {
    await store.write('A', g.record); await g.connect();
    await g.onFrame({ type: 'hello', host: 'h', member: wrapped.member, admitted: true, access: 'collaborator' });
    await store.signOut('A'); now += 2 * 60 * 60 * 1000;
    socket.onmessage!({ data: JSON.stringify({ type: 'presence', from: 'h', body: 'p1.v2.x', seq: 9 }) } as MessageEvent);
    await vi.advanceTimersByTimeAsync(20000);
    await vi.waitFor(() => expect(stale).toBe(1));
    await new Promise(resolve => setImmediate(resolve));
    expect(unhandled).toEqual([]);
  } finally { process.off('unhandledRejection', note); g.stop(); vi.useRealTimers(); }
});
it('keeps the usual close handling when the socket went before the key was saved', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const sockets: WebSocket[] = [];
  const g = new GuestRoom(store, 'A', { room: wrapped.room, relay, key: '', key_token: wrapped.token, key_ask: wrapped.secret, name: 'A', member: wrapped.member }, { fetch, token: async () => 'test', socket: () => {
    const socket = { send: () => {}, close: () => {}, onopen: null, onmessage: null, onclose: null } as unknown as WebSocket; sockets.push(socket); return socket;
  }, persist: async () => { sockets.at(-1)!.onclose!({ code: 1006, reason: '' } as CloseEvent); }, changed: () => {}, stale: () => {}, now: () => 1000 });
  await store.write('A', g.record); await g.connect();
  await g.onFrame({ type: 'hello', host: 'h', member: wrapped.member, admitted: true, access: 'collaborator' });
  await g.onFrame({ type: 'ack', from: 'h', body: wrapped.body, seq: 5 });
  expect(g.record.key).toBe(wrapped.key);
  await g.closed(4004);
  expect(g.left_org).toBe(true); expect(g.removed).toBe(true);
  g.stop();
});
it('keeps the one-time secret and token through a sign-out', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  await store.write('A', { room, relay, key: '', key_token: wrapped.token, key_ask: wrapped.secret, name: 'A', member: 'm' });
  await store.signOut('A'); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  expect((await store.rooms('A'))[0]).toMatchObject({ key: '', key_token: wrapped.token, key_ask: wrapped.secret });
});

it('passes over the room key the host hands to someone whose link had none', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const socket = { send: () => {}, close: () => {}, onopen: null, onmessage: null, onclose: null } as unknown as WebSocket;
  const g = new GuestRoom(store, 'A', { room, relay, key: encode(key), name: 'A', member: 'm' }, { fetch, token: async () => 'test', socket: () => socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 });
  await store.write('A', g.record); await g.connect();
  const hear = (f: object) => socket.onmessage!({ data: JSON.stringify(f) } as MessageEvent);
  const said = seal(key, 'host', 'event', room, 'e1', new TextEncoder().encode(JSON.stringify({ text: 'hello' })));
  hear({ type: 'hello', host: 'h', member: 'm', admitted: true, access: 'collaborator' });
  hear({ type: 'ack', from: 'h', body: 'keywrap.k1.eyJ0byI6InNvbWVvbmUgZWxzZSJ9', seq: 1 });
  hear({ type: 'event', from: 'h', body: said, seq: 2 });
  await vi.waitFor(() => expect(Object.keys(g.record.events ?? {})).toEqual(['e1']));
  expect(g.view().problem).toBeNull(); g.stop();
});
it('reads relay= while r= remains the native role hint', () => {
  const link = `${relay}/join/${room}#k=${encode(key)}&i=secret&r=viewer&relay=https://relay-staging.yoke.is`;
  expect(parseLink(link, relay, [relay, 'https://relay-staging.yoke.is']).relay).toBe('https://relay-staging.yoke.is');
});
it('detects a silent socket at 60s and reconnects with backoff and token refresh', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const sockets: WebSocket[] = [], refreshes: boolean[] = [];
  const g = new GuestRoom(store, 'A', { room, relay, key: encode(key), name: 'A', member: 'm' }, { fetch, token: async refresh => { refreshes.push(!!refresh); return 'test'; }, socket: () => {
    const socket = { send: () => {}, close: () => { socket.onclose?.({ code: 1006, reason: '' } as CloseEvent); }, onclose: null } as unknown as WebSocket; sockets.push(socket); return socket;
  }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => Date.now() });
  try {
    await store.write('A', g.record); await g.connect(); expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(59000); expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000); expect(g.connected).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    // IndexedDB callbacks run outside the fake timer queue.
    await new Promise<void>(resolve => { const tick = () => sockets.length > 1 ? resolve() : setImmediate(tick); tick(); });
    sockets[1].onclose!({ code: 4002, reason: '' } as CloseEvent);
    await vi.advanceTimersByTimeAsync(2000);
    await new Promise<void>(resolve => { const tick = () => refreshes.length > 2 ? resolve() : setImmediate(tick); tick(); });
    expect(refreshes).toEqual([false, false, true]);
  } finally { g.stop(); vi.useRealTimers(); }
});

it('reconnects at 60s of silence without waiting for the browser to finish closing the socket', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const sockets: WebSocket[] = [];
  // On a dead network close() waits for the relay's answer: Chrome reports the end a minute later.
  const g = new GuestRoom(store, 'A', { room, relay, key: encode(key), name: 'A', member: 'm', last_seq: 7 }, { fetch, token: async () => 'test', socket: () => {
    const socket = { send: vi.fn(), close: vi.fn(), onclose: null } as unknown as WebSocket; sockets.push(socket); return socket;
  }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => Date.now() });
  const settled = (done: () => boolean) => new Promise<void>(resolve => { let left = 200; const tick = () => done() || !left-- ? resolve() : setImmediate(tick); tick(); });
  try {
    await store.write('A', g.record); await g.connect();
    await vi.advanceTimersByTimeAsync(61000); await settled(() => sockets.length > 1);
    expect(sockets).toHaveLength(2);
    sockets[1].onopen!({} as Event);
    expect(JSON.parse(vi.mocked(sockets[1].send).mock.calls[0][0] as string)).toEqual({ type: 'auth', token: 'test', since: 7 });
    // What the given-up socket still says neither ends the new one nor counts as hearing from it.
    sockets[0].onclose?.({ code: 1006, reason: '' } as CloseEvent); await vi.advanceTimersByTimeAsync(5000);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(45000);
    sockets[0].onmessage!({ data: '{"type":"presence"}' } as MessageEvent);
    await vi.advanceTimersByTimeAsync(14000); await settled(() => sockets.length > 2);
    expect(sockets).toHaveLength(3);
  } finally { g.stop(); vi.useRealTimers(); }
});

it('shows at once a host message that another tab stored first', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  await store.write('A', { room, relay, key: encode(key), name: 'A', member: 'm', admitted: true, access: 'collaborator' });
  const shown: string[][] = [[], []];
  const tabs = (await Promise.all([store.rooms('A'), store.rooms('A')])).map(([saved], i): GuestRoom => {
    const tab: GuestRoom = new GuestRoom(store, 'A', saved, { fetch, token: async () => 'test', socket: () => { throw Error('unused'); }, persist: async () => {}, stale: () => {}, now: () => 1000, changed: () => { shown[i] = Object.keys(tab.record.events ?? {}); } });
    return tab;
  });
  const event = (id: string, seq: number) => ({ type: 'event', from: 'host-id', seq, body: seal(key, 'host', 'event', room, id, new TextEncoder().encode(JSON.stringify({ text: id }))) });
  for (const tab of tabs) await tab.onFrame({ type: 'hello', host: 'host-id', member: 'm', admitted: true, access: 'collaborator' });
  await tabs[0].onFrame(event('e1', 1));
  await tabs[1].onFrame(event('e1', 1));
  expect(shown).toEqual([['e1'], ['e1']]);
  // The second tab reads the store for something else before the frame reaches it.
  await tabs[0].onFrame(event('e2', 2));
  await tabs[1].flush();
  await tabs[1].onFrame(event('e2', 2));
  expect(shown[1]).toEqual(['e1', 'e2']);
  for (const tab of tabs) tab.stop();
});

/** A joined room connected through a stand-in socket, counting its writes and draws. */
async function catchingUp(record: object = {}) {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const sockets: any[] = [], count = { draws: 0 };
  const env = { fetch, token: async () => 'test', socket: () => { const s = { send: () => {}, close: vi.fn(), readyState: 1 }; sockets.push(s); return s as unknown as WebSocket; }, persist: async () => {}, stale: () => {}, now: () => 1000, changed: () => { count.draws++; } };
  const g = new GuestRoom(store, 'A', { room, relay, key: encode(key), name: 'A', member: 'm', ...record }, env);
  await store.write('A', g.record); await g.connect();
  const deliver = (f: object | string) => sockets.at(-1).onmessage({ data: typeof f === 'string' ? f : JSON.stringify(f) });
  const frame = (type: string, id: string, seq: number, value: unknown) => deliver({ type, from: 'h', seq, body: seal(key, 'host', type, room, id, new TextEncoder().encode(JSON.stringify(value))) });
  deliver({ type: 'hello', host: 'h', member: 'm', admitted: true, access: 'viewer', dm: true });
  await vi.waitFor(() => expect(g.connected && count.draws).toBeGreaterThan(0));
  await new Promise(resolve => setTimeout(resolve, 20));
  const writes = vi.spyOn(store, 'updateRoom'); count.draws = 0;
  return { store, g, sockets, count, writes, deliver, frame };
}
const channelList = { kind: 'channels', from: 'h', to: 'm', keys: {}, shared: { channels: [{ id: 'c1', name: 'Design', at: 1 }], names: {}, placed: {} } };
const theAgents = { kitchen_id: 'k', agents: [{ name: 'robin' }] };

it('takes a long backlog in a few writes and draws, so the channels and agents at its end are not kept waiting', async () => {
  const c = await catchingUp();
  for (let n = 1; n <= 400; n++) c.frame('event', `e${n}`, n, { type: 'sent', id: `s${n}` });
  c.frame('dm', 'dk-1', 401, channelList); c.frame('agents', 'a1', 402, theAgents);
  await vi.waitFor(() => expect(c.g.record.last_seq).toBe(402));
  await vi.waitFor(() => expect(c.count.draws).toBeGreaterThan(0));
  expect(Object.keys(c.g.record.events!)).toHaveLength(400);
  expect(c.g.view()).toMatchObject({ channels: { channels: [{ id: 'general' }, { id: 'c1' }] }, agents: theAgents });
  expect((await c.store.rooms('A'))[0]).toMatchObject({ last_seq: 402, agents: theAgents });
  expect(c.writes.mock.calls.length).toBeLessThanOrEqual(3); expect(c.count.draws).toBeLessThanOrEqual(3);
  c.g.stop();
});

it('takes canvas parts mixed into a backlog without splitting it, each part in order', async () => {
  const c = await catchingUp();
  const partId = (n: number) => String(n).padStart(32, '0');
  const part = (id: string) => ({ doc: 'task-1/plan', op: 'update', id, part: 0, parts: 1, data: 'AQID' });
  for (let n = 1; n <= 200; n++) {
    if (n % 2) c.frame('event', `e${n}`, n, { type: 'sent', id: `s${n}` });
    else c.frame('yjs', `${partId(n)}-0`, n, part(partId(n)));
  }
  c.frame('agents', 'a1', 201, theAgents);
  await vi.waitFor(() => expect(c.g.record.last_seq).toBe(201));
  expect(c.writes.mock.calls.filter(([, , change]) => change).length).toBeLessThanOrEqual(3);
  expect(Object.keys(c.g.record.events!)).toHaveLength(100);
  const got = () => (c.g as any).canvasParts.map((p: { id: string }) => p.id);
  await vi.waitFor(() => expect(got()).toHaveLength(100));
  expect(got()).toEqual(Array.from({ length: 100 }, (_, n) => partId(2 * n + 2)));
  c.g.stop();
});

it('splits a backlog too big for one write, and keeps a frame bigger than that by itself', async () => {
  const c = await catchingUp();
  // Sealed, e3 alone is over the 4 MiB saved in one write.
  for (let n = 1; n <= 5; n++) c.frame('event', `e${n}`, n, { type: 'sent', id: `s${n}`, text: 'x'.repeat(n === 3 ? 3_200_000 : 1) });
  await vi.waitFor(() => expect(c.g.record.last_seq).toBe(5), { timeout: 10_000 });
  expect(Object.keys(c.g.record.events!)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
  // e1 and e2 together, e3 by itself, then e4 and e5.
  expect(c.writes.mock.calls.filter(([, , change]) => change)).toHaveLength(3);
  c.g.stop();
}, 15_000);

it('keeps what opens around a message that does not, and says one could not be opened', async () => {
  const c = await catchingUp({ outbox: [] });
  c.frame('event', 'e1', 1, { type: 'sent', id: 's1' });
  c.deliver({ type: 'event', from: 'h', seq: 2, body: 'e2.v2.unreadable' });
  c.deliver('not a frame');
  c.frame('event', 'e9', 2, null);
  c.frame('yjs', 'c1-0', 3, { doc: 'task-1/plan', op: 'update', id: 'c1', part: 0, parts: 1, data: 'AQID' });
  c.frame('event', 'e3', 4, { type: 'sent', id: 's3' }); c.frame('agents', 'a1', 5, theAgents);
  await vi.waitFor(() => expect(c.g.record.last_seq).toBe(5));
  expect(Object.keys(c.g.record.events!)).toEqual(['e1', 'e3']); expect(c.g.record.agents).toEqual(theAgents);
  await vi.waitFor(() => expect(c.g.problem).toMatch('could not be opened'));
  await vi.waitFor(() => expect((c.g as any).canvasParts).toMatchObject([{ id: 'c1' }]));
  c.g.stop();
});

it('takes a hello between messages in the order it came: another host, and this person no longer let in', async () => {
  const c = await catchingUp();
  c.frame('event', 'e1', 1, { type: 'sent', id: 's1' });
  c.deliver({ type: 'hello', host: 'h2', member: 'm', admitted: false, access: 'viewer' });
  // From the last host, and a channel list for someone who isn't let in now.
  c.frame('event', 'e2', 2, { type: 'sent', id: 's2' });
  c.deliver({ type: 'event', from: 'h2', seq: 3, body: seal(key, 'host', 'event', room, 'e3', new TextEncoder().encode('{"type":"sent","id":"s3"}')) });
  c.deliver({ type: 'dm', from: 'h2', seq: 4, body: seal(key, 'host', 'dm', room, 'dk', new TextEncoder().encode(JSON.stringify({ ...channelList, from: 'h2' }))) });
  await vi.waitFor(() => expect(c.g.record.last_seq).toBe(3));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(Object.keys(c.g.record.events!)).toEqual(['e1', 'e3']); expect(c.g.view().channels).toBeNull();
  c.g.stop();
});

for (const entry of links) it(`shared native parse vector: ${entry.link}`, () => {
  const link = entry.link.replace('{room}', room).replace('{key}', encode(key));
  if (entry.relay) expect(parseLink(link, relay, [relay, 'https://relay-staging.yoke.is']).relay).toBe(entry.relay);
  else expect(() => parseLink(link, relay, [relay])).toThrow();
});
it('reports a finished join as settled only once the key has come and every queued message reached the relay', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const wire: any[] = [];
  const socket = { send: (text: string) => wire.push(JSON.parse(text)), close: () => {} } as unknown as WebSocket;
  const joined = vi.fn();
  const env = { fetch, token: async () => 'test', socket: () => socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000, joined };
  const queued = { id: 'q1', text: 'sent while joining', at: 1 };
  const g = new GuestRoom(store, 'A', { room, relay, key: encode(key), name: 'A', secret: 'invite', outbox: [queued] }, env);
  await store.write('A', g.record); await g.connect();
  await g.onFrame({ type: 'hello', host: 'h', member: 'm', admitted: true, access: 'collaborator' });
  expect(wire.filter(f => f.type === 'send')).toHaveLength(1);
  expect(joined).not.toHaveBeenCalled();
  const ack = { status: 'sent', message: 'm1' };
  // Another tab stored this ack first, so this tab's copy of the frame is a replay.
  await store.updateRoom('A', g.record, record => { record.outbox![0].ack = ack; record.last_seq = 2; });
  const ackFrame = { type: 'ack', from: 'h', body: seal(key, 'host', 'ack', room, queued.id, new TextEncoder().encode(JSON.stringify({ id: queued.id, ack }))), seq: 2 };
  await g.onFrame(ackFrame);
  expect(joined).toHaveBeenCalledTimes(1); expect(joined).toHaveBeenCalledWith(g);
  g.stop();

  // This tab read that ack from storage before its own copy of the frame came.
  const synced = vi.fn();
  const again = new GuestRoom(store, 'A', { room: 'c'.repeat(32), relay, key: encode(key), name: 'A', secret: 'invite', outbox: [queued] }, { ...env, joined: synced });
  await store.write('A', again.record); await again.connect();
  await again.onFrame({ type: 'hello', host: 'h', member: 'm', admitted: true, access: 'collaborator' });
  await store.updateRoom('A', again.record, record => { record.outbox![0].ack = ack; record.last_seq = 2; });
  await again.flush();
  expect(again.record.last_seq).toBe(2); expect(synced).not.toHaveBeenCalled();
  await again.onFrame(ackFrame);
  expect(synced).toHaveBeenCalledTimes(1);
  again.stop();

  const waiting = vi.fn();
  const token = encode(new Uint8Array(32).fill(7));
  const keyless = new GuestRoom(store, 'A', { room: 'b'.repeat(32), relay, key: '', name: 'A', secret: 'invite', key_token: token, key_ask: encode(new Uint8Array(32).fill(9)) }, { ...env, joined: waiting });
  await store.write('A', keyless.record); await keyless.connect();
  await keyless.onFrame({ type: 'hello', host: 'h', member: 'm', admitted: true, access: 'collaborator' });
  // The host's app sends the key over this socket, so a join still waiting for it keeps the socket.
  expect(waiting).not.toHaveBeenCalled();
  keyless.stop();
});

it('only accepts a registry for this room from its host after admission, independently of chat', async () => {
  const store = await BrowserStore.open(new IDBFactory());
  await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const record = { room, relay, key: encode(key), name: 'A', member: 'm', last_seq: 10 };
  const env = { fetch, token: async () => 'test', socket: () => { throw Error('unused'); }, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 100000 };
  const g = new GuestRoom(store, 'A', record, env);
  await store.write('A', record);
  const hello = { type: 'hello', host: 'h', member: 'm', access: 'viewer' };
  const registry = { project_id: 'project', repositories: ['team/app'], revision: 3, storage: { tasks: 'linear', memories: 'beads', chat: 'jsonl' } };
  const frame = (id: string) => ({ type: 'registry', from: 'h', body: seal(key, 'host', 'registry', id, 'version', new TextEncoder().encode(JSON.stringify(registry))) });
  await g.onFrame({ ...hello, admitted: false });
  await g.onFrame(frame(room));
  await g.onFrame({ ...hello, admitted: true });
  await g.onFrame({ ...frame(room), from: 'someone' });
  await expect(g.onFrame(frame('b'.repeat(32)))).rejects.toThrow();
  expect(g.view().registry).toBeUndefined();
  await g.onFrame(frame(room));
  expect(g.view()).toMatchObject({ registry, last_seq: 10, host_online: false });
  expect((await store.rooms('A'))[0].registry).toEqual(registry);
  await g.onFrame({ ...hello, admitted: false });
  expect(g.view().registry).toBeUndefined();
});
it('ignores a call, which it cannot join', async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  let changed = 0;
  const g = new GuestRoom(store, 'A', { room, relay, key: encode(key), name: 'A', member: 'm' }, { fetch, token: async () => 'test', socket: () => { throw Error('unused'); }, persist: async () => {}, changed: () => { changed++; }, stale: () => {}, now: () => 0 });
  await store.write('A', g.record);
  await g.onFrame({ type: 'hello', host: 'h', member: 'm', admitted: true, access: 'collaborator' });
  const before = JSON.stringify(g.record); changed = 0;
  for (const frame of [calls.on, calls.changing, calls.off, calls.ended]) await g.onFrame(frame);
  expect(JSON.stringify(g.record)).toBe(before); expect(changed).toBe(0);
  g.stop();
});

it("sends an Owner's own agent's message in the shape the host's app reads", async () => {
  const store = await BrowserStore.open(new IDBFactory()); await store.signIn({ sub: 'A', name: 'A', signedIn: true });
  const wire: any[] = [];
  const socket = { send: (text: string) => wire.push(JSON.parse(text)), close: () => {}, onopen: null, onmessage: null, onclose: null } as unknown as WebSocket;
  const g = new GuestRoom(store, 'A', { room, relay, key: encode(key), name: 'A', member: 'm' }, { fetch, token: async () => 'test-access', socket: () => socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 });
  await store.write('A', g.record); await g.connect(); socket.onopen!({} as Event);
  await g.onFrame({ type: 'hello', host: 'h', member: 'm', admitted: true, access: 'collaborator' });
  await g.send('@finch check the page', undefined, undefined, undefined, { member: 'm-dana', name: 'finch' });
  const [frame] = wire.filter(f => f.type === 'send');
  expect(JSON.parse(new TextDecoder().decode(open(key, 'guest', 'send', room, frame.body).plain))).toEqual({ text: '@finch check the page', agent: { member: 'm-dana', name: 'finch' } });
});
