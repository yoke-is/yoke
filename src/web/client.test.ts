import { it, expect, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { BrowserStore } from './store';
import { createWebClient, takeSignInInvite, takeSignInLink } from './client';
import { encode } from './seal';
import { parseLink } from './guest';
import { NAME_NEEDED } from '../joinNameLogic';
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

it('forgets which task news this browser was told, and only on Forget', async () => {
  const kept = new Map<string, string>([['yoke.told.r.m', '5'], ['yoke.told.other.n', '7'], ['yoke.theme', 'dark']]);
  const local = { get length() { return kept.size; }, key: (i: number) => [...kept.keys()][i] ?? null, getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); }, removeItem: (k: string) => { kept.delete(k); }, clear: () => kept.clear() };
  vi.stubGlobal('localStorage', local);
  try {
    const s = await setup('B'); await s.signIn();
    await s.store.write('B', { room: 'r', relay: cfg.relay, key: 'key', member: 'm', name: 'Room' });
    await s.client.invoke('auth_sign_out'); expect([...kept.keys()]).toContain('yoke.told.r.m');
    await s.client.invoke('web_forget');
    expect([...kept.keys()]).toEqual(['yoke.theme']); s.client.dispose();
  } finally { vi.unstubAllGlobals(); }
});

it.each([['drodio', 'Bea', 'DROdio', 'Bea'], ['Alice', 'drodio', 'Alice', 'DROdio']])('spells the names of %s and %s as they do when another account signs in', async (had, comes, hadShown, comesShown) => {
  const prompts: string[] = []; const s = await setup(comes, async text => { prompts.push(text); return false; });
  await s.store.signIn({ sub: 'A', name: had, signedIn: true });
  await s.store.write('A', { room: 'r', relay: cfg.relay, key: 'key', name: 'Room', secret: 'pending', outbox: [{ id: 'p', text: 'queued', at: 0 }] });
  await expect(s.signIn()).rejects.toMatchObject({ message: `Choose Use a different account on the sign-in page to log in as ${hadShown}, or use another browser profile.` });
  expect(prompts).toEqual([expect.stringContaining(`This browser has ${hadShown}'s projects. Signing in as ${comesShown} removes them`)]);
  s.client.dispose();
});

it.each(['auth_sign_out', 'web_forget'])('%s asks again if another tab queues a message during confirmation', async command => {
  const prompts: string[] = [];
  let enqueue!: () => Promise<void>;
  const s = await setup('B', async text => {
    prompts.push(text);
    if (prompts.length !== 1) return false;
    await enqueue();
    return true;
  });
  try {
    await s.signIn();
    const room = { room: 'r', relay: cfg.relay, key: 'key', member: 'm', name: 'Room' };
    await s.store.write('B', room);
    enqueue = () => s.store.write('B', { ...room, outbox: [{ id: 'later', text: 'Queued meanwhile', at: 0 }] });
    await s.client.invoke(command);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('0 unsent messages');
    expect(prompts[1]).toContain('1 unsent message');
    expect(s.session.get('yoke.sub')).toBe('B');
    expect(await s.store.rooms('B')).toMatchObject([{ outbox: [{ id: 'later' }] }]);
    expect(s.messages).not.toContainEqual({ type: 'signed-out', sub: 'B' });
  } finally { s.client.dispose(); }
});

it('carries only the chosen trusted invitation to the OAuth callback and reads it once', async () => {
  const s = await setup();
  const invite = `${cfg.relay}/join/${'a'.repeat(32)}#k=${encode(new Uint8Array(32))}&i=test&r=viewer`;
  await expect(s.client.invoke('web_prepare_invite', { link: `${invite}&relay=https://untrusted.example` })).rejects.toThrow('untrusted');
  await expect(s.client.invoke('guest_join', { link: `${invite}&relay=https://untrusted.example` })).rejects.toThrow('untrusted');
  await s.client.invoke('web_prepare_invite', { link: invite });
  expect(takeSignInInvite(s.env.session)).toBeNull();
  let navigate!: () => void;
  const redirected = new Promise<void>(resolve => { navigate = resolve; });
  s.env.navigate = navigate;
  void s.client.invoke('auth_sign_in');
  await redirected;
  expect(takeSignInInvite(s.env.session)).toBe(invite);
  expect(takeSignInInvite(s.env.session)).toBeNull();
  s.client.dispose();
});

it("tells the sign-in page which project the invite is for, in the part of its address no server is sent", async () => {
  const s = await setup();
  const invite = `${cfg.relay}/join/${'a'.repeat(32)}#k=${encode(new Uint8Array(32))}&i=test`;
  const page = (how = {}) => new Promise<URL>(resolve => { s.env.navigate = url => resolve(new URL(url)); void s.client.invoke('auth_sign_in', how); });
  expect((await page()).hash).toBe('');
  for (const [name, hash] of [["Dana's Garden", "#invited=Dana's%20Garden"], ['', '#invited='], [`a${'🌱'.repeat(80)}`, `#invited=a${'%F0%9F%8C%B1'.repeat(59)}`]]) {
    await s.client.invoke('web_prepare_invite', { link: `${invite}&n=${encodeURIComponent(name)}` });
    const at = await page();
    expect(at.hash).toBe(hash);
    expect((await page({ logIn: true })).hash).toBe(`#log-in&${hash.slice(1)}`);
    expect(at.href.slice(0, -at.hash.length)).not.toMatch(/invited|Garden|%F0|i=test/);
  }
  s.client.dispose();
});

it('carries a link nobody pressed Join on apart from one to join, and reads it once', async () => {
  const s = await setup();
  const invite = `${cfg.relay}/join/${'a'.repeat(32)}#k=${encode(new Uint8Array(32))}&i=test`;
  const signIn = () => new Promise<void>(resolve => { s.env.navigate = () => resolve(); void s.client.invoke('auth_sign_in'); });
  await s.client.invoke('web_prepare_invite', { link: invite, join: false });
  await signIn();
  expect(takeSignInInvite(s.env.session)).toBeNull();
  expect(takeSignInLink(s.env.session)).toBe(invite);
  expect(takeSignInLink(s.env.session)).toBeNull();
  // A cancelled sign-in, and words that aren't an invite, leave nothing behind.
  await s.client.invoke('web_prepare_invite', { link: invite, join: false });
  await signIn();
  await s.client.invoke('auth_cancel_sign_in');
  expect(takeSignInLink(s.env.session)).toBeNull();
  await s.client.invoke('web_prepare_invite', { link: invite, join: false });
  await expect(s.client.invoke('web_prepare_invite', { link: 'hello', join: false })).rejects.toThrow();
  await signIn();
  expect(takeSignInLink(s.env.session)).toBeNull();
  // Nor does a sign-in that can't start, or Forget this browser's projects.
  await s.client.invoke('web_prepare_invite', { link: invite, join: false });
  s.env.navigate = () => { throw new Error('blocked'); };
  await expect(s.client.invoke('auth_sign_in')).rejects.toBeTruthy();
  expect(takeSignInLink(s.env.session)).toBeNull();
  await signIn();
  await s.client.invoke('web_forget');
  expect(takeSignInLink(s.env.session)).toBeNull();
  s.client.dispose();
});

it("forgets a link kept for a sign-in that turned out not to be needed, but not one to join", async () => {
  const s = await setup();
  const invite = `${cfg.relay}/join/${'a'.repeat(32)}#k=${encode(new Uint8Array(32))}&i=test`;
  await s.signIn();
  const again = () => new Promise<void>(resolve => { s.env.navigate = () => resolve(); void s.client.invoke('auth_sign_in'); });
  // Pressed while the saved session was still being read, which then names someone.
  const reading = s.client.invoke('auth_person');
  await s.client.invoke('web_prepare_invite', { link: invite, join: false });
  expect(await reading).toMatchObject({ user_id: 'B' });
  await again();
  expect(takeSignInLink(s.env.session)).toBeNull();
  await s.client.invoke('web_prepare_invite', { link: invite });
  await s.client.invoke('auth_person');
  await again();
  expect(takeSignInInvite(s.env.session)).toBe(invite);
  s.client.dispose();
});

it('does not resume an invite after its sign-in prompt was canceled', async () => {
  const s = await setup();
  const invite = `${cfg.relay}/join/${'a'.repeat(32)}#k=${encode(new Uint8Array(32))}&i=test`;
  await s.client.invoke('web_prepare_invite', { link: invite });
  await s.client.invoke('auth_cancel_sign_in');
  await new Promise<void>(resolve => {
    s.env.navigate = () => resolve();
    void s.client.invoke('auth_sign_in');
  });
  expect(takeSignInInvite(s.env.session)).toBeNull();
  s.client.dispose();
});

it('saves no join while the sign-in service is down', async () => {
  const { encode } = await import('./seal');
  const store = await BrowserStore.open(new IDBFactory(), 'join-while-down');
  await store.signIn({ sub: 'A', name: 'Alice', signedIn: true });
  const session = new Map([['yoke.sub', 'A'], ['yoke.refresh', 'refresh']]);
  const authEnv: WebAuthEnv = { session: { getItem: k => session.get(k) ?? null, setItem: (k, v) => { session.set(k, v); }, removeItem: k => { session.delete(k); } }, channel: null, navigate: () => {}, now: () => 1000,
    fetch: (async () => new Response('', { status: 500 })) as typeof fetch };
  const transport = { fetch: (async () => { throw new Error('nothing is asked of the relay'); }) as typeof fetch, socket: () => { throw new Error('no socket'); }, persist: async () => {}, changed: () => {}, now: () => 1000 };
  const client = await createWebClient(cfg, authEnv, transport, [cfg.relay], async () => true, store);
  const link = `${cfg.relay}/join/${'c'.repeat(32)}#k=${encode(new Uint8Array(32))}&i=single-use`;
  await expect(client.invoke('guest_join', { link, name: 'someone' })).rejects.toMatchObject({ message: "Yoke's sign-in service isn't working right now. Try again in a minute." });
  expect(await store.rooms('A')).toEqual([]);
  // A project this browser already has opens from what it kept.
  const room = 'c'.repeat(32);
  await store.write('A', { room, relay: cfg.relay, key: encode(new Uint8Array(32)), name: 'Alice', member: 'member-A' });
  expect(await client.invoke('guest_join', { link, name: 'someone' })).toMatchObject({ room, member: 'member-A' });
  client.dispose(); store.db.close();
});

it('keeps the reason a saved join was refused for until the page listens', async () => {
  const { encode } = await import('./seal');
  const room = 'c'.repeat(32), store = await BrowserStore.open(new IDBFactory(), 'refused-early');
  await store.signIn({ sub: 'A', name: 'Alice', signedIn: true });
  await store.write('A', { room, relay: cfg.relay, key: encode(new Uint8Array(32)), name: 'Alice', secret: 'used' });
  const session = new Map([['yoke.sub', 'A'], ['yoke.refresh', 'refresh']]);
  const authEnv: WebAuthEnv = { session: { getItem: k => session.get(k) ?? null, setItem: (k, v) => { session.set(k, v); }, removeItem: k => { session.delete(k); } }, channel: null, navigate: () => {}, now: () => 1000,
    fetch: (async () => new Response(JSON.stringify({ access_token: `h.${btoa(JSON.stringify({ sub: 'A' }))}.s`, refresh_token: 'refresh', expires_in: 3600 }))) as typeof fetch };
  const sockets: WebSocket[] = [];
  const transport = { fetch: (async (url: string) => url.endsWith('/redeem') ? new Response('{}', { status: 403 }) : new Response(JSON.stringify({ projects: [], invites: [] }))) as typeof fetch,
    socket: () => { const socket = { close: () => {}, send: () => {} } as unknown as WebSocket; sockets.push(socket); return socket; }, persist: async () => {}, changed: () => {}, now: () => 1000 };
  const client = await createWebClient(cfg, authEnv, transport, [cfg.relay], async () => true, store);
  await expect.poll(() => sockets.length).toBe(1);
  sockets[0].onclose!({ code: 4003, reason: 'not a member' } as CloseEvent);
  await expect.poll(async () => (await store.rooms('A')).length).toBe(0);
  expect(await client.invoke('app_mode')).toMatchObject({ rooms: [] });
  const heard: unknown[] = [];
  await client.listen('guest-forgotten', ({ payload }) => heard.push(payload));
  expect(heard).toEqual([{ room, why: "This invite was already used, or isn't valid. Ask the owner for a new link." }]);
  await client.listen('guest-forgotten', ({ payload }) => heard.push(payload));
  expect(heard).toHaveLength(1);
  client.dispose(); store.db.close();
});

it('says a waiting join is in trouble only while it waits, and gives a reason only when refused', async () => {
  const { encode } = await import('./seal');
  const room = 'c'.repeat(32), store = await BrowserStore.open(new IDBFactory(), 'join-in-trouble');
  await store.signIn({ sub: 'A', name: 'Alice', signedIn: true });
  await store.write('A', { room, relay: cfg.relay, key: encode(new Uint8Array(32)), name: 'Alice', secret: 'used' });
  const session = new Map([['yoke.sub', 'A'], ['yoke.refresh', 'refresh']]);
  const authEnv: WebAuthEnv = { session: { getItem: k => session.get(k) ?? null, setItem: (k, v) => { session.set(k, v); }, removeItem: k => { session.delete(k); } }, channel: null, navigate: () => {}, now: () => 1000,
    fetch: (async () => new Response(JSON.stringify({ access_token: `h.${btoa(JSON.stringify({ sub: 'A' }))}.s`, refresh_token: 'refresh', expires_in: 3600 }))) as typeof fetch };
  const sockets: WebSocket[] = [];
  const transport = { fetch: (async (url: string) => url.endsWith('/redeem') ? new Response('{}', { status: 503 }) : new Response(JSON.stringify({ projects: [], invites: [] }))) as typeof fetch,
    socket: () => { const socket = { close: () => {}, send: () => {} } as unknown as WebSocket; sockets.push(socket); return socket; }, persist: async () => {}, changed: () => {}, now: () => 1000 };
  const client = await createWebClient(cfg, authEnv, transport, [cfg.relay], async () => true, store);
  await expect.poll(() => sockets.length).toBe(1);
  sockets[0].onclose!({ code: 4003, reason: 'not a member' } as CloseEvent);
  const trouble = "Yoke couldn't join this project yet. Trying again…";
  await expect.poll(async () => (await client.invoke<{ problem: string | null }>('guest_view')).problem).toBe(trouble);
  // The invite had been taken after all: the next hello finishes the join.
  await expect.poll(() => sockets.length, { timeout: 5000 }).toBe(2);
  sockets[1].onmessage!({ data: JSON.stringify({ type: 'hello', member: 'member-A', host: 'host', admitted: true, access: 'collaborator' }) } as MessageEvent);
  await expect.poll(async () => client.invoke('guest_view')).toMatchObject({ member: 'member-A', problem: null });
  client.dispose();

  // The sign-in service is down when a waiting join is tried again.
  await store.write('A', { room, relay: cfg.relay, key: encode(new Uint8Array(32)), name: 'Alice', secret: 'waiting' });
  const down = await createWebClient(cfg, { ...authEnv, fetch: (async () => new Response('', { status: 500 })) as typeof fetch }, transport, [cfg.relay], async () => true, store);
  await expect.poll(async () => (await down.invoke<{ problem: string | null }>('guest_view')).problem).toBe(trouble);
  const link = `${cfg.relay}/join/${room}#k=${encode(new Uint8Array(32))}&i=waiting`;
  await expect(down.invoke('guest_join', { link, name: 'Alice' })).rejects.toMatchObject({ message: "Yoke's sign-in service isn't working right now. Try again in a minute." });
  // Another tab gives the join up: nothing was refused.
  const heard: unknown[] = [];
  await down.listen('guest-forgotten', ({ payload }) => heard.push(payload));
  await store.removePending('A', (await store.rooms('A'))[0]);
  await down.invoke('guest_view');
  expect(heard).toEqual([{ room }]);
  down.dispose(); store.db.close();
}, 15_000);

it('goes on when another tab used the invite first, and says when the relay is out of reach or the project is gone', async () => {
  const { encode } = await import('./seal');
  const room = 'c'.repeat(32), store = await BrowserStore.open(new IDBFactory(), 'join-elsewhere');
  await store.signIn({ sub: 'A', name: 'Alice', signedIn: true });
  await store.write('A', { room, relay: cfg.relay, key: encode(new Uint8Array(32)), name: 'Alice', secret: 'used' });
  const session = new Map([['yoke.sub', 'A'], ['yoke.refresh', 'refresh']]);
  const authEnv: WebAuthEnv = { session: { getItem: k => session.get(k) ?? null, setItem: (k, v) => { session.set(k, v); }, removeItem: k => { session.delete(k); } }, channel: null, navigate: () => {}, now: () => 1000,
    fetch: (async () => new Response(JSON.stringify({ access_token: `h.${btoa(JSON.stringify({ sub: 'A' }))}.s`, refresh_token: 'refresh', expires_in: 3600 }))) as typeof fetch };
  const sockets: WebSocket[] = [];
  let used = async () => {};
  const transport = { fetch: (async (url: string) => {
    if (!url.endsWith('/redeem')) return new Response(JSON.stringify({ projects: [], invites: [] }));
    await used();
    return new Response('{}', { status: 403 });
  }) as typeof fetch,
    socket: () => { const socket = { close: () => {}, send: () => {} } as unknown as WebSocket; sockets.push(socket); return socket; }, persist: async () => {}, changed: () => {}, now: () => 1000 };
  const client = await createWebClient(cfg, authEnv, transport, [cfg.relay], async () => true, store);
  await expect.poll(() => sockets.length).toBe(1);
  const problem = async () => (await client.invoke<{ problem: string | null }>('guest_view')).problem;
  sockets[0].onclose!({ code: 1006, reason: '' } as CloseEvent);
  await expect.poll(problem).toBe("Yoke couldn't join this project yet. Trying again…");
  await expect.poll(() => sockets.length, { timeout: 5000 }).toBe(2);
  // Another tab joins with the same invite while this one is being told it was used.
  used = async () => { await store.commitJoin('A', (await store.rooms('A'))[0], { access: 'viewer', admitted: true, member: 'member-A', name: 'Alice' }); };
  const forgotten: unknown[] = [];
  await client.listen('guest-forgotten', ({ payload }) => forgotten.push(payload));
  sockets[1].onclose!({ code: 4003, reason: 'not a member' } as CloseEvent);
  await expect.poll(async () => client.invoke('guest_view'), { timeout: 5000 }).toMatchObject({ member: 'member-A', problem: null });
  await expect.poll(() => sockets.length, { timeout: 8000 }).toBe(3);
  expect(forgotten).toEqual([]);
  client.dispose();

  // A newer invite to the same project was opened meanwhile.
  await store.write('A', { room, relay: cfg.relay, key: encode(new Uint8Array(32)), name: 'Alice', secret: 'waiting', fallback: { secret: 'newer', key: encode(new Uint8Array(32)) } });
  const gone = await createWebClient(cfg, authEnv, transport, [cfg.relay], async () => true, store);
  await expect.poll(() => sockets.length).toBe(4);
  sockets[3].onclose!({ code: 4005, reason: '' } as CloseEvent);
  await expect.poll(async () => (await store.rooms('A')).length).toBe(0);
  await gone.invoke('guest_view');
  const whys: unknown[] = [];
  await gone.listen('guest-forgotten', ({ payload }) => whys.push(payload));
  expect(whys).toEqual([{ room, why: "This project can't be opened any more. Ask the owner for a new link." }]);
  gone.dispose();

  // Someone the relay knows but won't let in now may be let in later, so the join is kept.
  await store.write('A', { room, relay: cfg.relay, key: encode(new Uint8Array(32)), name: 'Alice', secret: 'waiting' });
  const out = await createWebClient(cfg, authEnv, transport, [cfg.relay], async () => true, store);
  await expect.poll(() => sockets.length).toBe(5);
  sockets[4].onclose!({ code: 4004, reason: 'not a member' } as CloseEvent);
  await expect.poll(async () => (await out.invoke<{ problem: string | null }>('guest_view')).problem).toBe("Your Yoke account can't open this project now. Ask the owner.");
  expect(await store.rooms('A')).toHaveLength(1);
  out.dispose();

  // The relay says the project is gone when it is asked to join, too: there is nothing to try again.
  await store.removePending('A', (await store.rooms('A'))[0]);
  const early = await createWebClient(cfg, authEnv, { ...transport, fetch: (async () => Response.json({ error: 'no_room' }, { status: 404 })) as typeof fetch }, [cfg.relay], async () => true, store);
  await expect(early.invoke('guest_join', { link: `${cfg.relay}/join/${room}#k=${encode(new Uint8Array(32))}&i=waiting`, name: 'Alice' })).rejects.toThrow("This project can't be opened any more. Ask the owner for a new link.");
  expect(await store.rooms('A')).toEqual([]);
  early.dispose();

  // Another tab was refused first, and has already let the join go.
  await store.write('A', { room, relay: cfg.relay, key: encode(new Uint8Array(32)), name: 'Alice', secret: 'waiting' });
  used = async () => { await store.removePending('A', (await store.rooms('A'))[0]); };
  const second = await createWebClient(cfg, authEnv, transport, [cfg.relay], async () => true, store);
  await expect.poll(() => sockets.length).toBe(6);
  sockets[5].onclose!({ code: 4003, reason: 'not a member' } as CloseEvent);
  await expect.poll(async () => (await store.rooms('A')).length).toBe(0);
  const told: unknown[] = [];
  await second.listen('guest-forgotten', ({ payload }) => told.push(payload));
  await expect.poll(async () => { await second.invoke('guest_view'); return told; }).toEqual([{ room, why: "This invite was already used, or isn't valid. Ask the owner for a new link." }]);
  second.dispose(); store.db.close();
}, 20_000);

it.each(['with the key', 'with a one-time token'])('hands back the unused invite of a saved join that needs a name, %s', async kind => {
  const room = 'c'.repeat(32), code = encode(new Uint8Array(32)), store = await BrowserStore.open(new IDBFactory(), `unnamed-${kind}`);
  const invite = kind === 'with the key' ? { key: code } : { key: '', key_token: code, key_ask: code };
  await store.signIn({ sub: 'A', name: '', signedIn: true });
  await store.write('A', { room, relay: cfg.relay, name: '', secret: 'unused', projectName: 'Garden & shed', join_id: 'saved', ...invite });
  const session = new Map([['yoke.sub', 'A'], ['yoke.refresh', 'refresh']]);
  const authEnv: WebAuthEnv = { session: { getItem: k => session.get(k) ?? null, setItem: (k, v) => { session.set(k, v); }, removeItem: k => { session.delete(k); } }, channel: null, navigate: () => {}, now: () => 1000,
    fetch: (async () => Response.json({ access_token: `h.${btoa(JSON.stringify({ sub: 'A' }))}.s`, refresh_token: 'refresh', expires_in: 3600 })) as typeof fetch };
  const sockets: WebSocket[] = [], redeems: string[] = [];
  const transport = { fetch: (async (url: string) => {
    if (!url.endsWith('/redeem')) return Response.json({ projects: [], invites: [] });
    redeems.push(url);
    return Response.json({ error: 'name_needed' }, { status: 409 });
  }) as typeof fetch,
    socket: () => { const socket = { close: () => {}, send: () => {} } as unknown as WebSocket; sockets.push(socket); return socket; }, persist: async () => {}, changed: () => {}, now: () => 1000 };
  const client = await createWebClient(cfg, authEnv, transport, [cfg.relay], async () => true, store);
  await expect.poll(() => sockets.length).toBe(1);
  sockets[0].onclose!({ code: 4003, reason: 'not a member' } as CloseEvent);
  await expect.poll(async () => (await store.rooms('A')).length).toBe(0);
  const told: { room: string; why: string; link: string }[] = [];
  await client.listen('guest-forgotten', ({ payload }) => told.push(payload as typeof told[0]));
  await expect.poll(async () => { await client.invoke('guest_view'); return told.length; }).toBe(1);
  expect(told[0]).toMatchObject({ room, why: NAME_NEEDED, name: 'Garden & shed' });
  const { key_ask: _, ...asked } = invite as { key: string; key_token?: string; key_ask?: string };
  expect(parseLink(told[0].link, cfg.relay, [cfg.relay], true)).toEqual({ room, relay: cfg.relay, secret: 'unused', projectName: 'Garden & shed', ...asked });
  expect(redeems, 'it is not tried again by itself').toHaveLength(1);
  client.dispose(); store.db.close();
});

for (const answer of ['hello', 'unauthorized', 'nothing', 'joined elsewhere', 'joined elsewhere, keyed'] as const) it(`asks whether it is in before giving up a used invite (${answer})`, async () => {
  const { encode } = await import('./seal');
  const room = 'c'.repeat(32), key = encode(new Uint8Array(32)), store = await BrowserStore.open(new IDBFactory(), `used-by-me-${answer}`);
  await store.signIn({ sub: 'A', name: 'Alice', signedIn: true });
  const session = new Map([['yoke.sub', 'A'], ['yoke.refresh', 'refresh']]);
  const authEnv: WebAuthEnv = { session: { getItem: k => session.get(k) ?? null, setItem: (k, v) => { session.set(k, v); }, removeItem: k => { session.delete(k); } }, channel: null, navigate: () => {}, now: () => 1000,
    fetch: (async () => new Response(JSON.stringify({ access_token: `h.${btoa(JSON.stringify({ sub: 'A' }))}.s`, refresh_token: 'refresh', expires_in: 3600 }))) as typeof fetch };
  // Another tab tries too, and the relay took this person in on that try, whose answer hasn't come.
  // Or they had joined with this invite in another app, and nothing else was tried here.
  const transport = { fetch: (async (url: string) => {
    if (!url.endsWith('/redeem')) return Response.json({ projects: [], invites: [] });
    if (!answer.startsWith('joined elsewhere')) await store.updateRoom('A', (await store.rooms('A'))[0], record => { record.tries = (record.tries ?? 0) + 1; });
    return Response.json({ error: 'invite_used_or_unknown' }, { status: 403 });
  }) as typeof fetch,
    socket: () => {
      const socket = { close: () => {}, send: () => {
        if (answer === 'hello' || answer.startsWith('joined elsewhere')) socket.onmessage!({ data: JSON.stringify({ type: 'hello', member: 'member-A', host: 'host', admitted: false, access: 'viewer' }) } as MessageEvent);
        else socket.onclose!({ code: answer === 'nothing' ? 1006 : 4001, reason: answer === 'nothing' ? '' : 'unauthorized' } as CloseEvent);
      } } as unknown as WebSocket;
      setTimeout(() => socket.onopen?.({} as Event));
      return socket;
    }, persist: async () => {}, changed: () => {}, now: () => 1000 };
  const client = await createWebClient(cfg, authEnv, transport, [cfg.relay], async () => true, store);
  const joining = client.invoke('guest_join', { link: `${cfg.relay}/join/${room}#${answer === 'joined elsewhere' ? `w=${key}` : `k=${key}`}&i=spent`, name: 'Alice' });
  if (answer === 'hello' || answer === 'joined elsewhere, keyed') {
    await joining;
    await expect.poll(async () => (await store.rooms('A'))[0]).toMatchObject({ room, key, member: 'member-A' });
  } else if (answer !== 'nothing') {
    await expect(joining).rejects.toThrow('This invite was already used');
    expect(await store.rooms('A')).toEqual([]);
  } else {
    // It couldn't be asked, so the join is kept for another try.
    await expect(joining).rejects.toThrow("Yoke couldn't join this project just now. Try again.");
    expect(await store.rooms('A')).toHaveLength(1);
  }
  client.dispose(); store.db.close();
});

it('keeps a newer invite when the one before it is refused', async () => {
  const store = await BrowserStore.open(new IDBFactory(), 'newer-invite');
  await store.signIn({ sub: 'A', name: 'Alice', signedIn: true });
  const link = { room: 'c'.repeat(32), relay: cfg.relay, key: 'key', name: 'Alice' };
  const { record } = await store.stageJoin('A', { ...link, secret: 'first' });
  await store.stageJoin('A', { ...link, secret: 'second' });
  expect(await store.removePending('A', record)).toBe(false);
  expect(await store.rooms('A')).toHaveLength(1);
  // With the project itself gone, no invite to it is any use.
  expect(await store.removePending('A', record, true)).toBe(true);
  expect(await store.rooms('A')).toEqual([]);
  store.db.close();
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
  const transport = { fetch: (async (url: string) => {
    if (url.endsWith('/api/projects')) return new Response(JSON.stringify({ projects: [], invites: [] }));
    redeems++;
    if (redeems === 1) throw new Error('response lost');
    return new Response(JSON.stringify({ member: 'member-A', name: 'Alice', role: 'collaborator', admitted: true }), { status: 201 });
  }) as typeof fetch,
    socket: () => { const socket = { close: () => {}, send: (data: string) => { wire.push(JSON.parse(data)); } } as WebSocket; sockets.push(socket); return socket; }, persist: async () => {}, changed: () => {}, now: () => 1000 };
  const room = 'c'.repeat(32), key = encode(new Uint8Array(32));
  const link = `${cfg.relay}/join/${room}#k=${key}&i=single-use`;
  const before = await createWebClient(cfg, authEnv, transport, [cfg.relay], async () => true, store);
  await expect(before.invoke('guest_join', { link, name: 'Alice' })).rejects.toThrow("Yoke couldn't join this project just now. Try again.");
  expect(redeems).toBe(1); before.dispose(); store.db.close();
  const reopened = await BrowserStore.open(factory, database);
  const after = await createWebClient(cfg, authEnv, transport, [cfg.relay], async () => true, reopened);
  try {
    // Startup starts recovery without waiting for its socket.
    await expect.poll(() => sockets.length).toBe(1);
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

it('starts usable while a pending room waits on a token refresh that never settles', async () => {
  const store = await BrowserStore.open(new IDBFactory());
  await store.signIn({ sub: 'A', name: 'Alice', signedIn: true });
  const room = 'd'.repeat(32), key = encode(new Uint8Array(32));
  await store.write('A', { room, relay: cfg.relay, key, name: 'Alice', secret: 'pending-invite', outbox: [{ id: 'queued', text: 'unsent', at: 1 }] });
  const session = new Map([['yoke.sub', 'A'], ['yoke.refresh', 'refresh']]);
  const authEnv: WebAuthEnv = { session: { getItem: k => session.get(k) ?? null, setItem: (k, v) => { session.set(k, v); }, removeItem: k => { session.delete(k); } }, channel: null, navigate: () => {}, now: () => 1000,
    fetch: (() => new Promise<Response>(() => {})) as typeof fetch };
  const socket = vi.fn();
  const starting = createWebClient(cfg, authEnv, { fetch: authEnv.fetch, socket, persist: async () => {}, changed: () => {}, now: () => 1000 }, [cfg.relay], async () => true, store, null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const client = await Promise.race([starting, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 3000); })]);
  clearTimeout(timer);
  expect(client).not.toBeNull();
  try {
    expect(await client!.invoke('list_projects')).toEqual([]);
    expect(await client!.invoke('guest_view')).toMatchObject({ room, secret: 'pending-invite', connected: false });
    expect(socket).not.toHaveBeenCalled();
    expect((await store.rooms('A'))[0]).toMatchObject({ room, secret: 'pending-invite', outbox: [{ id: 'queued' }] });
  } finally { client?.dispose(); }
});
