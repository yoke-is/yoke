import { it, expect } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { BrowserStore } from './store';
import { createWebClient } from './client';
import type { WebAuthEnv } from './auth';
const cfg = { issuer: 'https://clerk.test', clientId: 'test', relay: 'https://yoke.is', redirect: 'https://app.test/oauth/callback' };
async function setup(sub = 'B', confirm = async (_text: string) => true) {
  const store = await BrowserStore.open(new IDBFactory());
  const session = new Map<string, string>(); let navigation = '';
  const messages: unknown[] = [];
  const env: WebAuthEnv = { session: { getItem: key => session.get(key) ?? null, setItem: (key, value) => { session.set(key, value); }, removeItem: key => { session.delete(key); } }, channel: { postMessage: m => { messages.push(m); }, onmessage: null }, navigate: url => { navigation = url; }, now: () => 1000,
    fetch: (async url => new Response(JSON.stringify(String(url).endsWith('/oauth/token') ? { access_token: `h.${btoa(JSON.stringify({ sub }))}.s`, refresh_token: 'refresh', expires_in: 3600 } : String(url).endsWith('/oauth/userinfo') ? { sub, name: sub } : {}))) as typeof fetch };
  const client = await createWebClient(cfg, env, { fetch: env.fetch, socket: () => { throw Error('unused'); }, persist: async () => {}, changed: () => {}, now: () => 1000 }, [cfg.relay], confirm, store);
  const signIn = async () => { await client.auth.beginSignIn(); const state = new URL(new URL(navigation).searchParams.get('resume')!).searchParams.get('state'); return client.finishSignIn(new URL(`${cfg.redirect}?code=test&state=${state}`)); };
  return { client, store, session, env, signIn, messages };
}
it('switches only after confirmation, purges A and fences a missed-broadcast A write', async () => {
  const prompts: string[] = []; const s = await setup('B', async text => { prompts.push(text); return true; });
  await s.store.signIn({ sub: 'A', name: 'Alice', signedIn: true });
  await s.store.write('A', { room: 'r', relay: cfg.relay, key: 'key', name: 'Room', secret: 'pending', outbox: [{ id: 'p', text: 'queued', at: 0 }] });
  await s.signIn(); expect(prompts[0]).toContain('1 unsent'); expect(await s.store.rooms('B')).toEqual([]); expect(s.messages).toContainEqual({ type: 'signed-out', sub: 'A' });
  await expect(s.store.write('A', 'r')).rejects.toThrow(); s.client.dispose();
});
it('cancel preserves the previous person and drops the new tokens', async () => {
  const s = await setup('B', async () => false); await s.store.signIn({ sub: 'A', name: 'Alice', signedIn: true });
  await s.store.write('A', { room: 'r', relay: cfg.relay, key: 'key', name: 'Room', secret: 'pending' });
  await expect(s.signIn()).rejects.toMatchObject({ kind: 'auth' });
  expect(s.session.get('yoke.refresh')).toBeUndefined(); expect((await s.store.snapshot()).record?.sub).toBe('A'); expect(await s.store.rooms('A')).toHaveLength(1); s.client.dispose();
});
it('awaits local purge before broadcast and ignores a delayed broadcast after fresh sign-in', async () => {
  const s = await setup('B'); await s.signIn();
  await s.store.write('B', { room: 'r', relay: cfg.relay, key: 'key', name: 'Room', events: { e1: 'private' } });
  await s.client.invoke('auth_sign_out');
  expect((await s.store.snapshot()).rooms[0].events).toBeUndefined(); expect(s.messages).toContainEqual({ type: 'signed-out', sub: 'B' });
  await s.signIn(); await s.env.channel!.onmessage!({ data: { type: 'signed-out', sub: 'B' } });
  expect(s.session.get('yoke.refresh')).toBeTruthy(); s.client.dispose();
});
it('forgets keys even after the tab has already signed out', async () => {
  const s = await setup('B'); await s.signIn();
  await s.store.write('B', { room: 'r', relay: cfg.relay, key: 'key', member: 'm', name: 'Room' });
  await s.client.invoke('auth_sign_out'); expect(s.session.get('yoke.sub')).toBeUndefined();
  await s.client.invoke('web_forget'); expect((await s.store.snapshot()).rooms).toEqual([]); expect((await s.store.snapshot()).record).toBeUndefined(); s.client.dispose();
});

for (const recovery of ['hello', 'not-member']) it(`recovers a pending join after reloading the whole client (${recovery})`, async () => {
  const { encode } = await import('./seal');
  const factory = new IDBFactory(), database = 'reload-pending';
  const store = await BrowserStore.open(factory, database);
  await store.signIn({ sub: 'A', name: 'Alice', signedIn: true });
  const session = new Map([['yoke.sub', 'A'], ['yoke.refresh', 'refresh']]);
  const authEnv: WebAuthEnv = { session: { getItem: k => session.get(k) ?? null, setItem: (k, v) => { session.set(k, v); }, removeItem: k => { session.delete(k); } }, channel: null, navigate: () => {}, now: () => 1000,
    fetch: (async () => new Response(JSON.stringify({ access_token: `h.${btoa(JSON.stringify({ sub: 'A' }))}.s`, refresh_token: 'refresh', expires_in: 3600 }))) as typeof fetch };
  let redeems = 0;
  const sockets: WebSocket[] = [], wire: unknown[] = [];
  const transport = { fetch: (async () => {
    redeems++;
    if (redeems === 1) throw new Error('response lost');
    return new Response(JSON.stringify({ member: 'member-A', name: 'Alice', role: 'collaborator', admitted: true }), { status: 201 });
  }) as typeof fetch,
    socket: () => { const socket = { close: () => {}, send: (data: string) => { wire.push(JSON.parse(data)); } } as WebSocket; sockets.push(socket); return socket; }, persist: async () => {}, changed: () => {}, now: () => 1000 };
  const room = 'c'.repeat(32), key = encode(new Uint8Array(32));
  const link = `${cfg.relay}/join/${room}#k=${key}&i=single-use`;
  const before = await createWebClient(cfg, authEnv, transport, [cfg.relay], async () => true, store);
  await expect(before.invoke('guest_join', { link, name: 'Alice' })).rejects.toThrow('response lost');
  expect(redeems).toBe(1); before.dispose(); store.db.close();
  const reopened = await BrowserStore.open(factory, database);
  const after = await createWebClient(cfg, authEnv, transport, [cfg.relay], async () => true, reopened);
  try {
    expect(sockets).toHaveLength(1);
    expect(await after.invoke('list_projects')).toEqual([]);
    // A repeated click during recovery shares the startup socket and keeps the stored secret.
    await after.invoke('guest_join', { link, name: 'Alice' }); expect(sockets).toHaveLength(1); expect(redeems).toBe(1);
    sockets[0].onopen!({} as Event);
    expect(wire).toMatchObject([{ type: 'auth', since: 0 }]); expect(JSON.stringify(wire)).not.toContain('single-use');
    if (recovery === 'hello') sockets[0].onmessage!({ data: JSON.stringify({ type: 'hello', member: 'member-A', host: 'host', admitted: true, access: 'collaborator' }) } as MessageEvent);
    else sockets[0].onclose!({ code: 4003, reason: 'not a member' } as CloseEvent);
    await expect.poll(async () => (await reopened.rooms('A'))[0].member).toBe('member-A');
    expect((await reopened.rooms('A'))[0]).toMatchObject({ room, key, member: 'member-A' });
    expect((await reopened.rooms('A'))[0].secret).toBeUndefined(); expect(redeems).toBe(recovery === 'hello' ? 1 : 2);
    expect(await after.invoke('list_projects')).toMatchObject([{ id: room }]);
  } finally { after.dispose(); reopened.db.close(); }
});
