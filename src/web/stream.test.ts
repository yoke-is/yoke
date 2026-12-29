import { afterEach, expect, it, vi } from 'vitest';
import { keepLiveLink, liveLink, StreamApi, StreamProject, takeKeptLiveLink, takeLiveLink } from './stream';

const RELAY = 'https://yoke.is', ROOM = 'a'.repeat(32), STREAM = 'b'.repeat(32), TOKEN = 'c'.repeat(64);
const AT = `${RELAY}/api/projects/${ROOM}/streams/${STREAM}`;
const said = (seq: number, text: string, more: object = {}, channel = 'general') =>
  ({ seq, at: seq, kind: 'message', ref: channel, data: { id: `m${seq}`, text }, ...more });
const memory = () => { const m = new Map<string, string>(); return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }; };

/** A stream over a stand-in server: what each read answers, every request made, and its sockets. */
function fixture({ signIn = false } = {}) {
  const answers: Record<string, any> = {
    '/channels': { channels: [{ id: 'general', name: 'General', agents: null }], seq: 5 },
    '/tasks': { tasks: [{ id: 't1', title: 'Plant', status: 'open', seq: 2 }], comments: {}, omitted: 0, seq: 5 },
    '/members': { host: 'user_hana', members: [{ id: 'user_hana', name: 'Hana', role: 'owner' }, { name: '\uE000n8\uE001', role: 'collaborator' }], seq: 5 },
    '/channels/general/messages': { messages: [said(1, 'hi', { by: 'user_hana' }), said(3, 'hush')], more: false },
  };
  const asked: { path: string; method: string; headers: Record<string, string> }[] = [], sockets: any[] = [];
  const token = vi.fn(async () => 'signed');
  const env = {
    token, now: () => 1000, changed: vi.fn(), persist: async () => {}, stale: () => {},
    socket: (url: string) => { const s = { url, send: vi.fn(), close: vi.fn() }; sockets.push(s); return s as unknown as WebSocket; },
    fetch: (async (url: string, init: RequestInit) => {
      expect(url.startsWith(AT)).toBe(true);
      const path = url.slice(AT.length);
      asked.push({ path, method: init.method!, headers: init.headers as Record<string, string> });
      const a = await (typeof answers[path] === 'function' ? answers[path]() : answers[path]);
      return a?.error ? Response.json({ error: a.error }, { status: a.status }) : Response.json(a ?? { error: 'not_found' }, { status: a ? 200 : 404 });
    }) as typeof fetch,
  };
  const p = new StreamProject(new StreamApi(env, RELAY, { room: ROOM, stream: STREAM, token: TOKEN }), ROOM, env, () => signIn);
  open.push(p);
  const say = (m: object, s = sockets.at(-1)) => s.onmessage({ data: JSON.stringify(m) });
  const hello = (more: object = {}) => say({ type: 'hello', stream: STREAM, name: 'Garden', host: 'Hana', level: 'full', visibility: 'anyone', state: 'live', ...more });
  const socket = (n: number) => vi.waitFor(() => expect(sockets).toHaveLength(n), { timeout: 4000 });
  const start = async () => { await p.open(); await socket(1); hello(); await vi.waitFor(() => expect(p.shown).toBe(true)); };
  return { p, answers, asked, sockets, socket, token, say, hello, start, texts: () => p.thread().map((e) => (e as any).text), first: (n = 0) => { sockets[n].onopen(); return JSON.parse(sockets[n].send.mock.calls[0][0]); } };
}
const open: StreamProject[] = [];
afterEach(() => { vi.useRealTimers(); open.splice(0).forEach((p) => p.stop()); });

it('reads a live link, and takes its token out of the address before anything else', () => {
  const at = { pathname: `/live/${ROOM}/${STREAM}/`, hash: `#t=${TOKEN}&relay=https://relay-staging.yoke.is` };
  const replaceState = vi.fn();
  expect(takeLiveLink(at, { replaceState })).toEqual({ room: ROOM, stream: STREAM, token: TOKEN, relay: 'https://relay-staging.yoke.is' });
  expect(replaceState).toHaveBeenCalledWith(null, '', `/live/${ROOM}/${STREAM}`);
  expect(liveLink({ pathname: at.pathname, hash: '' })?.token).toBeNull();
  expect(liveLink({ pathname: at.pathname, hash: '#t=short' })?.token).toBeNull();
  for (const pathname of ['/', `/join/${ROOM}`, `/live/${ROOM}`, `/live/${ROOM}/xyz`, `/live/${ROOM}/${STREAM}/tasks`]) expect(liveLink({ pathname, hash: at.hash })).toBeNull();
  replaceState.mockClear();
  expect(takeLiveLink({ pathname: `/join/${ROOM}`, hash: '#k=1' }, { replaceState })).toBeNull();
  expect(replaceState).not.toHaveBeenCalled();
});

it('keeps the link through a sign-in once, and not one it cannot read', () => {
  const tab = memory(), link = { room: ROOM, stream: STREAM, token: TOKEN, relay: null };
  keepLiveLink(tab, link);
  expect(takeKeptLiveLink(tab)).toEqual(link);
  expect(tab.m.size).toBe(0);
  expect(takeKeptLiveLink(tab)).toBeNull();
  for (const bad of ['{', 'null', '{"room":"x"}']) { tab.setItem('yoke.web.live', bad); expect(takeKeptLiveLink(tab)).toBeNull(); expect(tab.m.size).toBe(0); }
});

it('says hello before it reads, asks with the token alone, and goes on from what it read', async () => {
  const f = fixture(); await f.p.open(); await f.socket(1);
  expect(f.first()).toEqual({ type: 'watch', token: TOKEN });
  expect(f.sockets[0].url).toBe(`wss://yoke.is/api/projects/${ROOM}/streams/${STREAM}/ws`);
  expect(f.asked).toEqual([]);
  f.hello();
  await vi.waitFor(() => expect(f.p.shown).toBe(true));
  expect(f.asked.map((a) => a.path).sort()).toEqual(['/channels', '/channels/general/messages', '/members', '/tasks']);
  for (const a of f.asked) expect(a).toMatchObject({ method: 'GET', headers: { 'x-yoke-stream-token': TOKEN } });
  expect(f.asked.some((a) => 'authorization' in a.headers)).toBe(false);
  expect(f.token).not.toHaveBeenCalled();
  expect(f.p.view()).toMatchObject({ stream: true, access: 'viewer', connected: true, omitted_beads: 0 });
  expect(f.p.listed.name).toBe('Garden');
  vi.useFakeTimers();
  f.sockets[0].onclose({ code: 1006 });
  expect(f.p.state).toBe('reconnecting');
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.first(1)).toEqual({ type: 'watch', token: TOKEN, since: 5 });
});

it('takes in what comes next once, and ignores a page of events from before what it holds', async () => {
  const f = fixture(); await f.start();
  f.say({ type: 'event', ...said(7, 'more', { by: 'user_hana' }) });
  f.say({ type: 'event', seq: 8, at: 8, kind: 'task', ref: 't1', data: { status: 'closed' } });
  f.say({ type: 'event', seq: 6, at: 6, kind: 'task', ref: 't1', data: { title: 'Older', status: 'open' } });
  f.say({ type: 'event', ...said(4, 'older') });
  f.say({ type: 'more', seq: 8 });
  await vi.waitFor(() => expect(f.sockets[0].send).toHaveBeenLastCalledWith('{"type":"attach"}'));
  expect(f.texts()).toEqual(['hi', 'hush', 'more']);
  expect(f.p.beads()).toMatchObject([{ id: 't1', title: 'Plant', status: 'closed' }]);
  // The read and the one change taken in: words, and what came too late, aren't changes to a task.
  expect(f.p.taskChanges).toBe(2);
});

it('gives each person with no id a place of their own, and nobody hidden another’s words', async () => {
  const f = fixture();
  f.answers['/channels/general/messages'].messages.push(said(4, 'again'), { seq: 5, at: 5, kind: 'message', ref: 'general', withheld: true, data: {} });
  await f.start();
  expect(f.texts()).toEqual(['hi', 'hush', 'again']);
  const [hana, a, b] = f.p.thread().map((e: any) => e.author);
  expect(hana.name).toBe('Hana');
  expect([a.name, b.name]).toEqual(['\uE000n8\uE001', '\uE000n8\uE001']);
  expect(a.id).not.toBe(b.id);
  expect(f.p.members()).toHaveLength(2);
});

it('sends no write, whoever asks', async () => {
  const f = fixture(); await f.start();
  const before = f.asked.length;
  await expect(f.p.send('hello')).rejects.toMatchObject({ code: 'viewer' });
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) await expect(f.p.call(method, '/tasks', {})).rejects.toMatchObject({ code: 'viewer' });
  expect(f.asked).toHaveLength(before);
  expect(f.sockets[0].send).not.toHaveBeenCalled();
});

it('reads everything again at another level, and keeps nothing asked for at the last one', async () => {
  const f = fixture(); await f.start();
  let late!: (a: object) => void;
  f.answers['/channels'] = { channels: [{ id: 'general', name: 'General', agents: null }, { id: 'c2', name: 'New', agents: null }], seq: 6 };
  f.answers['/channels/c2/messages'] = () => new Promise((done) => { late = done; });
  f.say({ type: 'channels' });
  await vi.waitFor(() => expect(late).toBeTypeOf('function'));
  const old = late;
  // The connection drops with that answer still to come, and is back at another level.
  vi.useFakeTimers();
  f.sockets[0].onclose({ code: 1006 });
  await vi.advanceTimersByTimeAsync(1000);
  vi.useRealTimers();
  f.answers['/channels/general/messages'] = { messages: [said(1, 'hidden now')], more: false };
  f.answers['/channels/c2/messages'] = { messages: [], more: false };
  f.hello({ level: 'floor' });
  await vi.waitFor(() => expect(f.texts()).toEqual(['hidden now']));
  old({ messages: [said(2, 'from before', {}, 'c2')], more: false });
  await new Promise((done) => setTimeout(done, 10));
  expect(f.texts()).toEqual(['hidden now']);
});

it('counts the tasks left out, and counts again when one of them changes', async () => {
  const f = fixture(); f.answers['/tasks'].omitted = 120; await f.start();
  expect(f.p.view().omitted_beads).toBe(120);
  vi.useFakeTimers();
  f.answers['/tasks'] = { tasks: [{ id: 't9', title: 'Newest', status: 'open', seq: 9 }], omitted: 121, seq: 9 };
  f.say({ type: 'event', seq: 9, at: 9, kind: 'task', ref: 't9', data: { title: 'Newest', status: 'open' } });
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.p.beads().map((b) => b.id)).toEqual(['t9']);
  expect(f.p.view().omitted_beads).toBe(121);
});

it('reads two pages of each channel, then one more each time someone scrolls up to the oldest', async () => {
  const f = fixture(), page = (from: number) => ({ messages: [said(from, `n${from}`), said(from + 1, `n${from + 1}`)], more: true });
  f.answers['/channels/general/messages'] = page(30);
  f.answers['/channels/general/messages?before=30'] = page(20);
  f.answers['/channels/general/messages?before=20'] = { ...page(10), more: false };
  await f.start();
  expect(f.texts()).toEqual(['n20', 'n21', 'n30', 'n31']);
  await Promise.all([f.p.older('general'), f.p.older('general')]);
  expect(f.texts()).toEqual(['n10', 'n11', 'n20', 'n21', 'n30', 'n31']);
  const reads = f.asked.length;
  await f.p.older('general');
  expect(f.asked).toHaveLength(reads);
});

it.each([
  [4010, 'ended'], [4003, 'removed'], [4014, 'members-only'], [4012, 'sign-in'],
])('on %i it is over: %s, with nothing of the project left', async (code, state) => {
  const f = fixture(); await f.start();
  f.sockets[0].onclose({ code });
  expect(f.p.state).toBe(state);
  expect(f.texts()).toEqual([]);
  expect(f.p.beads()).toEqual([]);
});

it('says who is watching only once the server asks, and with a new sign-in once when that one ran out', async () => {
  const f = fixture({ signIn: true }); await f.p.open(); await f.socket(1);
  expect(f.first()).not.toHaveProperty('auth');
  f.sockets[0].onclose({ code: 4012 });
  await f.socket(2);
  expect(f.first(1)).toMatchObject({ auth: 'signed' });
  f.sockets[1].onclose({ code: 4002 });
  await f.socket(3);
  expect(f.token).toHaveBeenCalledWith(true);
  f.sockets[2].onclose({ code: 4002 });
  expect(f.p.state).toBe('sign-in');
});

it('stops saying who is watching once the stream is for anyone again', async () => {
  const f = fixture({ signIn: true }); await f.p.open(); await f.socket(1);
  f.sockets[0].onclose({ code: 4012 });
  await f.socket(2);
  f.hello({ level: 'none', visibility: 'members' });
  await vi.waitFor(() => expect(f.p.shown).toBe(true));
  expect(f.asked.at(-1)!.headers).toHaveProperty('authorization');
  const n = f.asked.length;
  f.say({ type: 'state', state: 'live', visibility: 'anyone', level: 'full' });
  await vi.waitFor(() => expect(f.asked.length).toBeGreaterThan(n + 3));
  for (const a of f.asked.slice(n)) expect(a.headers).not.toHaveProperty('authorization');
  // Back to members, the server knows this socket's person still, and the reads say so too.
  const m = f.asked.length;
  f.say({ type: 'state', state: 'live', visibility: 'members', level: 'none' });
  await vi.waitFor(() => expect(f.asked.length).toBeGreaterThan(m + 3));
  for (const a of f.asked.slice(m)) expect(a.headers).toHaveProperty('authorization');
  const last = f.asked.length;
  f.say({ type: 'state', state: 'live', visibility: 'anyone', level: 'full' });
  await vi.waitFor(() => expect(f.asked.length).toBeGreaterThan(last + 3));
  f.sockets[1].onclose({ code: 1006 });
  await f.socket(3);
  expect(f.first(2)).not.toHaveProperty('auth');
});

it('waits out a pause: before anything was read, and while someone scrolls up', async () => {
  const f = fixture();
  await f.p.open(); await f.socket(1);
  vi.useFakeTimers();
  f.sockets[0].onclose({ code: 4017 });
  expect(f.p.state).toBe('paused');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.sockets).toHaveLength(2);
  vi.useRealTimers();
  f.answers['/channels/general/messages'] = { messages: [said(30, 'c')], more: true };
  f.answers['/channels/general/messages?before=30'] = { messages: [said(20, 'b')], more: true };
  f.hello();
  await vi.waitFor(() => expect(f.p.state).toBe('live'));
  await vi.waitFor(() => expect(f.p.shown).toBe(true));
  let late!: (a: object) => void;
  f.answers['/channels/general/messages?before=20'] = () => new Promise((done) => { late = done; });
  f.say({ type: 'state', state: 'paused', visibility: 'anyone', level: 'full' });
  await vi.waitFor(() => expect(f.p.state).toBe('paused'));
  const older = f.p.older('general');
  await vi.waitFor(() => expect(late).toBeTypeOf('function'));
  // The Resume comes before the answer from during the pause.
  f.say({ type: 'state', state: 'live', visibility: 'anyone', level: 'full' });
  await vi.waitFor(() => expect(f.p.state).toBe('live'));
  late({ error: 'paused', status: 423 });
  await older;
  expect(f.p.state).toBe('live');
  expect(f.texts()).toEqual(['b', 'c']);
  f.answers['/channels/general/messages?before=20'] = { messages: [said(10, 'a')], more: false };
  await f.p.older('general');
  expect(f.texts()).toEqual(['a', 'b', 'c']);
});

it('is full until its person tries again, but gets back by itself once it has shown the project', async () => {
  const f = fixture(); await f.p.open(); await f.socket(1);
  vi.useFakeTimers();
  f.sockets[0].onclose({ code: 4011 });
  expect(f.p.state).toBe('full');
  await vi.advanceTimersByTimeAsync(120_000);
  expect(f.sockets).toHaveLength(1);
  f.p.again();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.sockets).toHaveLength(2);
  vi.useRealTimers();
  f.hello(); await vi.waitFor(() => expect(f.p.shown).toBe(true));
  vi.useFakeTimers();
  f.sockets[1].onclose({ code: 4011 });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.sockets).toHaveLength(3);
});

it('counts a task held back whole instead of showing it, and opens none', async () => {
  const f = fixture(), held = { id: 't2', seq: 3, title: '\uE000x12\uE001', withheld: true };
  f.answers['/tasks'].tasks.push(held, { seq: 4, title: '\uE000x12\uE001', withheld: true });
  f.answers['/tasks/t2'] = { task: held, changes: [], earlier: 0, comments: 0 };
  await f.start();
  expect(f.p.beads().map((b) => b.id)).toEqual(['t1']);
  expect(f.p.view().omitted_beads).toBe(2);
  await expect(f.p.bead('t2')).rejects.toMatchObject({ code: 'not_found' });
});

it('stays connected while nothing happens, by asking the server every 20 seconds', async () => {
  const f = fixture(); await f.start();
  const send = f.sockets[0].send;
  vi.useFakeTimers();
  // The heartbeat began before the clock was held, so the connection is made again under it.
  f.sockets[0].onclose({ code: 1006 });
  await vi.advanceTimersByTimeAsync(1000);
  f.hello(); await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(f.sockets[1].send).toHaveBeenLastCalledWith('{"type":"ping"}');
  expect(send).not.toHaveBeenCalledWith('{"type":"ping"}');
  f.say({ type: 'pong' });
  await vi.advanceTimersByTimeAsync(40_000);
  expect(f.sockets[1].send).toHaveBeenCalledTimes(3);
  expect(f.p.state).toBe('live');
});

it.each([[{ kind: 'auth' }, 'sign-in', 1], [{ kind: 'unreachable' }, 'opening', 2]])('with a sign-in answering %j: %s', async (error, state, sockets) => {
  const f = fixture({ signIn: true }); await f.p.open(); await f.socket(1);
  f.token.mockRejectedValueOnce(error);
  vi.useFakeTimers();
  f.sockets[0].onclose({ code: 4012 });
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.p.state).toBe(state);
  expect(f.sockets).toHaveLength(sockets);
});

it.each([[{ kind: 'auth' }, 'sign-in', 0], [{ kind: 'unreachable' }, 'reconnecting', 1]])('when a sign-in ran out and a new one answers %j: %s', async (error, state, tasks) => {
  const f = fixture({ signIn: true }); await f.start();
  f.p.stream.signedIn = true;
  f.token.mockRejectedValueOnce(error);
  vi.useFakeTimers();
  f.sockets[0].onclose({ code: 4002 });
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.p.beads()).toHaveLength(tasks);
  expect(f.sockets).toHaveLength(1 + tasks);
  expect(f.p.state).toBe(state);
});

it('tries a full stream once however often its button is pressed', async () => {
  const f = fixture(); await f.p.open(); await f.socket(1);
  f.sockets[0].onclose({ code: 4011 });
  f.p.again(); f.p.again();
  expect(f.p.state).toBe('opening');
  await new Promise((done) => setTimeout(done, 5));
  expect(f.sockets).toHaveLength(2);
});

it('reads the board after a pause that came before it could', async () => {
  const f = fixture(); f.answers['/tasks'].omitted = 1; await f.start();
  const board = { tasks: [{ id: 't9', title: 'Newest', status: 'open', seq: 9 }], omitted: 1, seq: 9 };
  f.answers['/tasks'] = { error: 'paused', status: 423 };
  vi.useFakeTimers();
  f.say({ type: 'event', seq: 9, at: 9, kind: 'task', ref: 't9', data: { title: 'Newest', status: 'open' } });
  await vi.advanceTimersByTimeAsync(5000);
  f.say({ type: 'state', state: 'paused', visibility: 'anyone', level: 'full' });
  await vi.advanceTimersByTimeAsync(30_000);
  const reads = f.asked.length;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.asked).toHaveLength(reads);
  f.answers['/tasks'] = board;
  f.say({ type: 'state', state: 'live', visibility: 'anyone', level: 'full' });
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.p.beads().map((b) => b.id)).toEqual(['t9']);
});

it('reads again at the next hello when the read after a change of level failed', async () => {
  const f = fixture(); await f.p.open(); await f.socket(1);
  let answer!: (a: object) => void;
  const tasks = f.answers['/tasks'];
  f.answers['/tasks'] = () => new Promise((done) => { answer = done; });
  f.hello();
  await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
  f.sockets[0].onclose({ code: 1006 });
  await f.socket(2);
  f.hello({ level: 'floor' });
  await new Promise((done) => setTimeout(done, 5));
  f.answers['/tasks'] = { error: 'failed', status: 500 };
  answer(tasks);
  await vi.waitFor(() => expect(f.sockets[1].close).toHaveBeenCalled());
  expect(f.p.shown).toBe(false);
  // It had said it was live, so it says that it no longer is.
  f.answers['/tasks'] = tasks;
  f.sockets[1].onclose({ code: 1006 });
  expect(f.p.state).toBe('reconnecting');
  await vi.waitFor(() => expect(f.sockets).toHaveLength(3), { timeout: 4000 });
  f.hello({ level: 'floor' });
  await vi.waitFor(() => expect(f.p.beads()).toHaveLength(1));
});

it('reads the board once more for a change that came while it was being read', async () => {
  const f = fixture(); f.answers['/tasks'].omitted = 1; await f.start();
  let answer!: (a: object) => void;
  f.answers['/tasks'] = () => new Promise((done) => { answer = done; });
  const event = (seq: number) => f.say({ type: 'event', seq, at: seq, kind: 'task', ref: `t${seq}`, withheld: true, data: {} });
  vi.useFakeTimers();
  event(9);
  await vi.advanceTimersByTimeAsync(5000);
  event(10);
  await vi.advanceTimersByTimeAsync(0);
  // However long that takes, no other read begins that it could land after.
  const reads = f.asked.length;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(f.asked).toHaveLength(reads);
  f.answers['/tasks'] = { tasks: [], omitted: 3, seq: 10 };
  answer({ tasks: [], omitted: 2, seq: 9 });
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.p.view().omitted_beads).toBe(3);
});

it('keeps the count of tasks left out at the level it was read at', async () => {
  const f = fixture(); f.answers['/tasks'].omitted = 1; await f.start();
  let answer!: (a: object) => void;
  f.answers['/tasks'] = () => new Promise((done) => { answer = done; });
  vi.useFakeTimers();
  f.say({ type: 'event', seq: 9, at: 9, kind: 'task', ref: 't9', data: {} });
  await vi.advanceTimersByTimeAsync(5000);
  f.answers['/tasks'] = { tasks: [], omitted: 7, seq: 9 };
  f.say({ type: 'state', state: 'live', visibility: 'members', level: 'floor' });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.p.view().omitted_beads).toBe(7);
  answer({ tasks: [], omitted: 2, seq: 9 });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.p.view().omitted_beads).toBe(7);
});

it('forgets the count of tasks left out with the tasks, when a pause keeps them from being read', async () => {
  const f = fixture(); f.answers['/tasks'].omitted = 4; await f.start();
  f.say({ type: 'state', state: 'paused', visibility: 'members', level: 'floor' });
  await vi.waitFor(() => expect(f.p.state).toBe('paused'));
  expect(f.p.beads()).toEqual([]);
  expect(f.p.view().omitted_beads).toBe(0);
});
