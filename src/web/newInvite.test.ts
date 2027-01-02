// A project this person is in that still waits for its key, and the links they open to it, against a
// stand-in relay and host that keep the rules of `redeem` and `leaveRefused` in relay/src/room.ts and
// `on_key_ask` in src-tauri/src/room.rs: an invite works once, each one used starts a new membership,
// and a token gets the key once.
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encode, parseKey, seal } from './seal';
import { BrowserStore, type RoomRecord } from './store';
import { createGuestBridge } from './tauri';

const relay = 'https://yoke.is', room = 'a'.repeat(32), sub = 'sam';
const roomKey = new Uint8Array(32).fill(9);
const USED = "This invite was already used, or isn't valid. Ask the owner for a new link.";
const LATER = "Yoke couldn't join this project just now. Try again.";
const utf8 = (s: string) => new TextEncoder().encode(s);
/** As `framed` in keywrap.ts. */
const framed = (label: string, parts: Uint8Array[]) => new Uint8Array([...utf8(label), ...parts.flatMap(p => [0, 0, p.length >> 8, p.length & 255, ...p])]);

interface Invite { token?: string; role: string; used: boolean; refuses?: [number, string] }
/** The relay and the host's app. `answers`: what becomes of each redeem; `lost` takes the invite and
 *  the answer never comes, `offline` never gets there. */
class Relay {
  invites = new Map<string, Invite>(); redeems: string[] = []; asks: string[] = [];
  answers: 'come' | 'lost' | 'offline' = 'come';
  member: { role: string; membership: string } | null = null; private joins = 0;
  private joined(role: string) { return this.member = { role, membership: `join-${++this.joins}` }; }
  tokens = new Set<string>(); hostAnswers = true;
  /** Holds each redeem's answer until let go. */
  hold: Promise<void> | null = null;
  seq = 3; backlog: { seq?: number; [field: string]: unknown }[] = [];
  live = new Set<{ hear: (f: object) => void; shut: (code: number) => void }>();
  invite(name: string, { role = 'collaborator', reusable = false, refuses }: { role?: string; reusable?: boolean; refuses?: [number, string] } = {}) {
    const token = encode(crypto.getRandomValues(new Uint8Array(32)));
    this.invites.set(name, { role, used: false, ...(reusable ? {} : { token }), refuses });
    if (!reusable) this.tokens.add(token);
    return `${relay}/join/${room}#${reusable ? `k=${encode(roomKey)}` : `w=${token}`}&i=${name}`;
  }
  /** The invite used in Yoke for Mac, which has the key from it. */
  usedOnMac(name: string) {
    const invite = this.invites.get(name)!;
    invite.used = true; this.tokens.delete(invite.token!); this.joined(invite.role);
  }
  say(text: string) {
    const body = seal(roomKey, 'host', 'event', room, `e${++this.seq}`, utf8(JSON.stringify({ type: 'sent', id: `m${this.seq}`, text })));
    this.send({ type: 'event', from: 'host', seq: this.seq, body });
  }
  send(f: { seq?: number; [field: string]: unknown }) { if (f.seq) this.backlog.push(f); for (const s of this.live) s.hear(f); }
  fetch = (async (url: string, init: RequestInit) => {
    if (this.answers === 'offline') throw new Error('offline');
    if (String(url).endsWith('/leave')) {
      const named = JSON.parse(String(init.body)).membership, now = this.member?.membership;
      if (named !== undefined && now && named !== now) return Response.json({ error: 'joined_again', membership: now }, { status: 409 });
      return new Response(null, { status: 204 });
    }
    if (!String(url).endsWith('/redeem')) throw new Error('offline');
    const name = JSON.parse(String(init.body)).invite, invite = this.invites.get(name);
    this.redeems.push(name);
    await this.hold;
    const no = (status: number, error: string) => new Response(JSON.stringify({ error }), { status });
    if (invite?.refuses) return no(...invite.refuses);
    if (!invite || invite.used) return no(403, 'invite_used_or_unknown');
    if (invite.token) invite.used = true;
    const { membership } = this.joined(invite.role);
    if (this.answers === 'lost') throw new Error('connection reset');
    return new Response(JSON.stringify({ member: sub, name: 'Sam', role: invite.role, admitted: true, membership }), { status: 201 });
  }) as unknown as typeof fetch;
  socket = () => {
    const shut = (code: number, reason = '') => { this.live.delete(me); ws.onclose?.({ code, reason } as CloseEvent); };
    const me = { shut, hear: (f: object) => { queueMicrotask(() => ws.onmessage?.({ data: JSON.stringify(f) } as MessageEvent)); } };
    const ws = { readyState: 1, close: () => shut(1000), send: (text: string) => {
      const f = JSON.parse(text);
      if (f.type === 'auth') {
        if (!this.member) return void queueMicrotask(() => shut(4003));
        this.live.add(me);
        me.hear({ type: 'hello', host: 'host', member: sub, admitted: true, access: this.member.role });
        for (const old of this.backlog as { seq: number }[]) if (old.seq > f.since) me.hear(old);
      } else if (f.type === 'send' && f.body.startsWith('keyask.')) { this.asks.push(f.body); this.onAsk(f.body); }
    } } as unknown as WebSocket;
    queueMicrotask(() => ws.onopen?.({} as Event));
    return ws;
  };
  private onAsk(body: string) {
    const [, , pk, mac] = body.split('.'), guest = parseKey(pk)!;
    const token = [...this.tokens].find(t => encode(hmac(sha256, parseKey(t)!, framed('yoke keyask v1', [utf8(room), utf8(sub), guest]))) === mac);
    if (!token || !this.hostAnswers) return;
    this.tokens.delete(token);
    const secret = x25519.utils.randomSecretKey(), epk = x25519.getPublicKey(secret);
    const info = framed('yoke keywrap v1', [utf8(room), utf8(sub), epk, guest]);
    const ct = chacha20poly1305(hkdf(sha256, x25519.getSharedSecret(secret, guest), parseKey(token)!, info, 32), new Uint8Array(12), info).encrypt(utf8(encode(roomKey)));
    this.send({ type: 'ack', from: 'host', seq: ++this.seq, body: `keywrap.k1.${encode(utf8(JSON.stringify({ to: sub, epk: encode(epk), ct: encode(ct) })))}` });
  }
}

const open: { dispose(): void }[] = [];
afterEach(() => { for (const bridge of open.splice(0)) bridge.dispose(); });
/** Holds the relay's answers; the function given lets them go. */
function held(server: Relay) { let go!: () => void; server.hold = new Promise(r => { go = r; }); return go; }
async function browser(server = new Relay()) {
  const disk = new IDBFactory();
  const store = await BrowserStore.open(disk);
  await store.signIn({ sub, name: 'Sam', signedIn: true });
  const clock = { now: 1_000_000 };
  const tab = async () => {
    const mine = await BrowserStore.open(disk);
    const bridge = createGuestBridge(mine, { fetch: server.fetch, token: async () => 'test', socket: server.socket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => clock.now }, () => sub, relay, [relay]);
    open.push(bridge);
    return { bridge, join: (link: string) => bridge.invoke('guest_join', { link, name: 'Sam' }) };
  };
  const saved = async () => (await store.rooms(sub, true))[0];
  return { server, store, clock, tab, saved };
}
const chat = { events: { e1: { type: 'sent', id: 'm1', text: 'kept' } }, outbox: [{ id: 'queued', text: 'not sent yet', at: 1 }], last_seq: 3 };
/** In the project through the Mac app, its first link opened here too, and waiting for a key that link can't get. */
async function waiting() {
  const b = await browser(), first = b.server.invite('first');
  b.server.usedOnMac('first');
  b.server.answers = 'offline';
  const before = await b.tab();
  await expect(before.join(first)).rejects.toThrow(LATER);
  before.bridge.dispose();
  // The person's chat and unsent words from when this browser could read the project.
  await b.store.updateRoom(sub, await b.saved(), r => { Object.assign(r, structuredClone(chat)); });
  b.server.answers = 'come';
  const here = await b.tab();
  await here.bridge.recoverPending();
  await vi.waitFor(async () => expect(await b.saved()).toMatchObject({ member: sub, key: '' }));
  await vi.waitFor(() => expect(b.server.asks).toHaveLength(1));
  expect((await b.saved()).secret).toBeUndefined();
  return { ...b, here, first };
}
const hasKey = (r: RoomRecord) => { expect(r.key).toBe(encode(roomKey)); expect([r.key_ask, r.key_token, r.fallback, r.tries]).toEqual([undefined, undefined, undefined, undefined]); };

it('a new link gets the key for a project whose first request failed before the relay said hello', async () => {
  const { server, here, saved } = await waiting();
  server.say('said while it waited');
  expect(await here.join(server.invite('second'))).toMatchObject({ room, problem: null });
  await vi.waitFor(async () => hasKey(await saved()));
  expect(server.redeems).toEqual(['second']);
  // What came meanwhile opens, beside the chat and the unsent message from before.
  await vi.waitFor(async () => expect(Object.values((await saved()).events!).map(e => (e as { text: string }).text)).toEqual(['kept', 'said while it waited']));
  expect((await saved()).outbox).toMatchObject(chat.outbox);
  expect(await here.bridge.invoke('guest_view')).toMatchObject({ room, admitted: true });
});

it('the same new link opened twice is used once, and asks once', async () => {
  const { server, here, saved } = await waiting();
  server.hostAnswers = false;
  const second = server.invite('second');
  await here.join(second);
  await vi.waitFor(() => expect(server.asks).toHaveLength(2));
  const asked = await saved();
  expect(await here.join(second)).toMatchObject({ room, problem: null });
  expect(server.redeems).toEqual(['second']);
  expect(server.asks).toHaveLength(2);
  expect(await saved()).toEqual(asked);
});

it('a project that has its key is not touched by a new link', async () => {
  const { server, here, saved } = await waiting();
  await here.join(server.invite('second'));
  await vi.waitFor(async () => hasKey(await saved()));
  await vi.waitFor(async () => expect((await saved()).last_seq).toBe(server.seq));
  const had = await saved();
  await here.join(server.invite('third'));
  await here.join(server.invite('fourth', { role: 'viewer', reusable: true }));
  expect(server.redeems).toEqual(['second']);
  expect(await saved()).toEqual(had);
});

it.each([
  ['already used', 'first', undefined, USED],
  ['meant for another account', 'other', [403, 'not_member'] as [number, string], "This link can't let your Yoke account in. Ask the owner for a new link."],
  ['run out', 'old', [410, 'invite_expired'] as [number, string], 'This invite has expired. Ask the owner for a new link.'],
])('a link that is %s says why, and the ask from the newer one goes on', async (_what, name, refuses, why) => {
  const { server, here, first, saved, clock } = await waiting();
  server.hostAnswers = false;
  await here.join(server.invite('second'));
  await vi.waitFor(() => expect(server.asks).toHaveLength(2));
  const before = await saved();
  await expect(here.join(refuses ? server.invite(name, { refuses }) : first)).rejects.toThrow(why);
  expect(await saved()).toEqual(before);
  expect(await here.bridge.invoke('guest_view')).toMatchObject({ room, connected: true, problem: null });
  // The host answers the next ask, two hours on.
  server.hostAnswers = true; clock.now += 2 * 60 * 60 * 1000;
  for (const s of [...server.live]) s.shut(1006);
  await vi.waitFor(async () => hasKey(await saved()), 5000);
  expect((await saved()).outbox).toMatchObject(chat.outbox);
}, 20_000);

it.each(['come', 'lost'] as const)('Leave works at the first press after a new link replaced a join made here, when the answers %s', async (answers) => {
  const { server, tab, saved } = await browser();
  const here = await tab();
  server.hostAnswers = false;
  await here.join(server.invite('first'));
  await vi.waitFor(async () => expect(await saved()).toMatchObject({ member: sub, key: '', membership: 'join-1' }));
  const second = server.invite('second');
  server.answers = answers;
  if (answers === 'lost') {
    await expect(here.join(second)).rejects.toThrow(LATER);
    server.answers = 'come';
  }
  await here.join(second);
  expect(server.member).toMatchObject({ membership: 'join-2' });
  await here.bridge.invoke('guest_leave', { id: room });
  expect(await saved()).toBeUndefined();
});

it('a link at another role brings that role, and a reusable one brings the key itself', async () => {
  const { server, here, saved } = await waiting();
  server.say('said while it waited');
  await here.join(server.invite('lasting', { role: 'viewer', reusable: true }));
  await vi.waitFor(async () => hasKey(await saved()));
  expect(server.asks).toHaveLength(1);
  await vi.waitFor(async () => expect(Object.keys((await saved()).events!)).toEqual(['e1', 'e4']));
  expect(await here.bridge.invoke('guest_view')).toMatchObject({ access: 'viewer', admitted: true });
});

it.each(['by opening the link again', 'by itself after a reload'])('a new link whose answer was lost still gets the key, %s', async (how) => {
  const { server, here, saved, tab } = await waiting();
  const second = server.invite('second');
  server.answers = 'lost';
  await expect(here.join(second)).rejects.toThrow(LATER);
  expect(await saved()).toMatchObject(chat);
  server.answers = 'come';
  if (how === 'by opening the link again') await here.join(second);
  else {
    here.bridge.dispose();
    await (await tab()).bridge.invoke('guest_open', { room });
  }
  await vi.waitFor(async () => hasKey(await saved()));
  expect(server.redeems).toEqual(['second', 'second']);
});

it('an older link opened after a newer one whose answer was lost leaves the newer one to get the key', { timeout: 20_000 }, async () => {
  const { server, here, first, saved, clock } = await waiting();
  const older = server.invite('older');
  server.usedOnMac('older');
  server.hostAnswers = false; server.answers = 'lost';
  await expect(here.join(server.invite('second'))).rejects.toThrow(LATER);
  server.answers = 'offline';
  // Still out of reach: the newer one isn't given up for the older.
  await expect(here.join(older)).rejects.toThrow(LATER);
  expect((await saved()).fallback?.secret).toBe('second');
  // The link already in use here has nothing more to give, and changes nothing.
  const before = await saved();
  await here.join(first);
  expect(await saved()).toEqual(before);
  server.answers = 'come';
  await expect(here.join(older)).rejects.toThrow(USED);
  expect(await saved()).toMatchObject({ key_token: server.invites.get('second')!.token });
  server.hostAnswers = true; clock.now += 2 * 60 * 60 * 1000;
  for (const s of [...server.live]) s.shut(1006);
  await vi.waitFor(async () => hasKey(await saved()), 5000);
});

it('a new link opened before the relay says hello is used once it does', async () => {
  const b = await browser(), first = b.server.invite('first');
  b.server.usedOnMac('first'); b.server.answers = 'offline';
  const here = await b.tab();
  await expect(here.join(first)).rejects.toThrow(LATER);
  b.server.answers = 'come';
  await here.join(b.server.invite('second'));
  await vi.waitFor(async () => hasKey(await b.saved()));
  expect(b.server.redeems).toEqual(['second']);
});

it('a new link refused only once the relay says hello shows its reason in the project', async () => {
  const b = await browser(), first = b.server.invite('first');
  b.server.usedOnMac('first'); b.server.answers = 'offline';
  const here = await b.tab();
  await expect(here.join(first)).rejects.toThrow(LATER);
  b.server.answers = 'come';
  await here.join(b.server.invite('other', { refuses: [410, 'invite_expired'] }));
  await vi.waitFor(async () => expect(await here.bridge.invoke('guest_view')).toMatchObject({ problem: 'This invite has expired. Ask the owner for a new link.' }));
  expect(await b.saved()).toMatchObject({ member: sub, key_ask: expect.any(String) });
  await here.join(b.server.invite('third'));
  await vi.waitFor(async () => hasKey(await b.saved()));
  await vi.waitFor(async () => expect(await here.bridge.invoke('guest_view')).toMatchObject({ problem: null, admitted: true }));
});

it('two tabs that open the same new link use it once between them, and both read the project', async () => {
  const { server, here, saved, tab } = await waiting();
  const there = await tab(); await there.bridge.invoke('guest_open', { room });
  const go = held(server);
  const second = server.invite('second');
  const both = [here.join(second), there.join(second)];
  await vi.waitFor(() => expect(server.redeems).toEqual(['second', 'second']));
  go();
  await Promise.all(both);
  await vi.waitFor(async () => hasKey(await saved()));
  for (const t of [here, there]) await vi.waitFor(async () => expect(await t.bridge.invoke('guest_view')).toMatchObject({ admitted: true, connected: true, problem: null }));
});

it('another tab takes the key a reusable link brought, and misses nothing said before', async () => {
  const { server, here, saved, tab } = await waiting();
  const there = await tab(); await there.bridge.invoke('guest_open', { room });
  await vi.waitFor(() => expect(server.live.size).toBe(2));
  server.say('first'); server.say('second');
  // This tab has the key and is not connected again yet when the next message reaches the other one.
  const socket = server.socket; let connect!: () => void;
  const held = new Promise<void>(r => { connect = r; });
  let waits = true;
  server.socket = () => { const ws = socket(); if (waits) { const send = ws.send.bind(ws); ws.send = text => { void held.then(() => send(text as string)); }; } return ws; };
  const lasting = server.invite('lasting', { reusable: true });
  await here.join(lasting);
  hasKey(await saved());
  server.say('third');
  await new Promise(r => setTimeout(r, 50));
  waits = false; connect();
  await vi.waitFor(async () => expect(Object.values((await saved()).events!).map(e => (e as { text: string }).text).sort()).toEqual(['first', 'kept', 'second', 'third']));
  await vi.waitFor(async () => expect(await there.bridge.invoke('guest_view')).toMatchObject({ admitted: true, connected: true }));
});

it('someone taken out while waiting is let back in by a new link', async () => {
  const { server, here, saved } = await waiting();
  server.member = null;
  for (const s of [...server.live]) s.shut(4003);
  await vi.waitFor(async () => expect(await here.bridge.invoke('guest_view')).toMatchObject({ removed: true }));
  expect(await here.join(server.invite('second'))).toMatchObject({ removed: false });
  await vi.waitFor(async () => hasKey(await saved()));
  await vi.waitFor(async () => expect(await here.bridge.invoke('guest_view')).toMatchObject({ removed: false, admitted: true }));
});

it('a sign-out keeps a new link that is still to be used', async () => {
  const { server, store, here, saved, tab } = await waiting();
  server.answers = 'lost';
  await expect(here.join(server.invite('second'))).rejects.toThrow(LATER);
  await store.signOut(sub); await store.signIn({ sub, name: 'Sam', signedIn: true });
  server.answers = 'come';
  await (await tab()).bridge.invoke('guest_open', { room });
  await vi.waitFor(async () => hasKey(await saved()));
});

describe.each([['taken', undefined], ['refused', [410, 'invite_expired'] as [number, string]]])('while a new link that will be %s waits for its answer', (_answer, refuses) => {
  it('the key coming from the earlier ask ends the wait, and the answer changes nothing', { timeout: 20_000 }, async () => {
    const { server, here, saved, clock } = await waiting();
    const go = held(server), joining = here.join(server.invite('second', { refuses }));
    await vi.waitFor(() => expect(server.redeems).toEqual(['second']));
    server.tokens.add(server.invites.get('first')!.token!);
    clock.now += 2 * 60 * 60 * 1000;
    for (const s of [...server.live]) s.shut(1006);
    await vi.waitFor(async () => expect((await saved()).key).toBe(encode(roomKey)), 5000);
    go();
    expect(await joining).toMatchObject({ room, problem: null });
    await vi.waitFor(async () => hasKey(await saved()));
    expect((await saved()).outbox).toMatchObject(chat.outbox);
    expect(server.asks).toHaveLength(2);
  });

  it('a sign-out stops it, and the project and both asks are still saved', async () => {
    const { server, store, here, first, saved } = await waiting();
    const go = held(server), joining = here.join(server.invite('second', { refuses }));
    await vi.waitFor(() => expect(server.redeems).toEqual(['second']));
    await store.signOut(sub); await store.signIn({ sub, name: 'Sam', signedIn: true });
    go();
    await expect(joining).rejects.toThrow('This browser no longer has this project open.');
    expect(await saved()).toMatchObject({ member: sub, key_token: first.match(/w=([^&]+)/)![1], fallback: { secret: 'second' } });
  });

  it('leaving the project stops it, and the answer does not bring it back', async () => {
    const { server, here, saved } = await waiting();
    const go = held(server), joining = here.join(server.invite('second', { refuses }));
    await vi.waitFor(() => expect(server.redeems).toEqual(['second']));
    await here.bridge.invoke('guest_leave', { id: room });
    go();
    await expect(joining).rejects.toThrow('This browser no longer has this project open.');
    expect(await saved()).toBeUndefined();
  });
});
