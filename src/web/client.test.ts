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
