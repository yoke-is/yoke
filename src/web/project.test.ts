import { afterEach, expect, it, vi } from 'vitest';
import { messageMatches } from '../commandPaletteLogic';
import { chosenImage } from '../imageFeedbackLogic';
import { decodeReply, encodeReply } from '../replyLogic';
import { turns } from '../thread';
import { ProjectApi, ServerProject, relayHost, type Listed } from './project';

const RELAY = 'https://yoke.is', ME = 'user_me';
const listed: Listed = { project: 'p'.repeat(32), name: 'Garden', role: 'collaborator', admitted: true, host: 'Hana' };
const message = (seq: number, channel: string, text: string, more: object = {}, agent?: string, by = 'user_hana') =>
  ({ seq, at: seq, by, kind: 'message', ref: channel, ...(agent && { agent }), data: { id: `m${seq}`, text, ...more } });

/** A project over a stand-in server: what each GET answers, every write sent, and its sockets. */
function fixture(over: Partial<Listed> = {}) {
  const channels = [{ id: 'general', name: 'General', agents: null, people: null }, { id: 'c1', name: 'Secret', agents: null, people: [ME] }];
  const answers: Record<string, any> = {
    '/channels': { channels, seq: 5 }, '/tasks': { tasks: [{ id: 't1', title: 'Plant', seq: 2 }], seq: 5 }, '/requests': { requests: [], seq: 5 }, '/leases': { leases: [], seq: 5 },
    '/members': { host: 'user_hana', members: [{ id: 'user_hana', name: 'Hana', role: 'owner', admitted: true }, { id: ME, name: 'Me', role: 'collaborator', admitted: true }], seq: 5 },
    '/channels/general/messages': { messages: [message(1, 'general', 'hi')] }, '/channels/c1/messages': { messages: [message(3, 'c1', 'hush')] },
  };
  const writes: { path: string; body: any }[] = [], reads: string[] = [];
  const sockets: any[] = [];
  const net = { now: 1000, refuse: null as null | { status: number; error: string }, down: false, reply: {}, mine: { projects: [] as object[], invites: [] } };
  const env = {
    token: async () => 'token', now: () => net.now, changed: vi.fn(), persist: async () => {}, stale: () => {},
    socket: () => { const s = { send: vi.fn(), close: vi.fn() }; sockets.push(s); return s as unknown as WebSocket; },
    fetch: (async (url: string, init: RequestInit) => {
      if (url.endsWith('/api/projects')) return Response.json(net.mine);
      const path = url.slice(`${RELAY}/api/projects/${listed.project}`.length);
      if (init.method === 'GET') { reads.push(path); const answer = await answers[path]; return answer ? Response.json(answer) : Response.json({ error: 'not_found' }, { status: 404 }); }
      writes.push({ path, body: JSON.parse(String(init.body)) });
      if (net.down) throw new Error('offline');
      return net.refuse ? Response.json({ error: net.refuse.error }, { status: net.refuse.status }) : Response.json(net.reply, { status: 201 });
    }) as typeof fetch,
  };
  const p = new ServerProject(new ProjectApi(env as any, RELAY), { id: ME, name: 'Me Myself' }, { ...listed, ...over }, env as any);
  open.push(p);
  const say = (m: object, s = sockets.at(-1)) => s.onmessage({ data: JSON.stringify(m) });
  const start = async () => { await p.open(); await vi.waitFor(() => expect(sockets).toHaveLength(1)); say({ type: 'hello', role: p.listed.role, admitted: p.listed.admitted }); await vi.waitFor(() => expect(p.view().connected).toBe(true)); };
  return { p, answers, writes, reads, sockets, net, say, start, texts: () => p.thread().map(e => (e as any).text) };
}
const open: ServerProject[] = [];
afterEach(() => open.splice(0).forEach(p => p.stop()));

it('reads the project, then keeps it current from its events', async () => {
  const f = fixture(); await f.start();
  f.sockets[0].onopen();
  expect(JSON.parse(f.sockets[0].send.mock.calls[0][0])).toEqual({ type: 'auth', token: 'token', since: 5 });
  expect(f.texts()).toEqual(['hi', 'hush']);
  f.say({ type: 'event', ...message(6, 'general', 'more') });
  f.say({ type: 'event', seq: 7, at: 7, by: 'user_hana', kind: 'task', ref: 't1', data: { status: 'closed' } });
  // One already applied, sent again, changes nothing.
  f.say({ type: 'event', seq: 1, at: 1, by: 'user_hana', kind: 'task', ref: 't1', data: { title: 'Old' } });
  f.say({ type: 'more', seq: 7 });
  await vi.waitFor(() => expect(f.sockets[0].send).toHaveBeenLastCalledWith('{"type":"attach"}'));
  expect(f.texts()).toEqual(['hi', 'hush', 'more']);
  expect(f.p.beads()).toEqual([{ id: 't1', title: 'Plant', status: 'closed' }]);
  expect(f.p.view()).toMatchObject({ channels: { placed: { m3: 'c1' } }, host_online: true });
});

it('sends a message again under the same id after a lost answer, and shows it once', async () => {
  const f = fixture(); await f.start();
  f.net.down = true;
  await f.p.send('hello');
  expect(f.p.view().outbox).toMatchObject([{ text: 'hello', ack: null }]);
  f.net.down = false;
  f.say({ type: 'hello', role: 'collaborator', admitted: true });
  await vi.waitFor(() => expect(f.p.view().outbox).toMatchObject([{ ack: { status: 'sent' } }]));
  expect(new Set(f.writes.map(w => w.body.id)).size).toBe(1);
  expect(f.writes).toHaveLength(2);
  const { id, text } = f.writes[0].body;
  f.say({ type: 'event', seq: 8, at: 8, by: ME, kind: 'message', ref: 'general', data: { id, text } });
  await vi.waitFor(() => expect(f.p.view().outbox).toEqual([]));
  expect(f.texts().filter(t => t === 'hello')).toHaveLength(1);
});

it('sends a message waiting for the server to its own channel after the person is taken out of it', async () => {
  const f = fixture(); await f.start();
  f.net.down = true;
  await f.p.send('our secret', undefined, undefined, 'c1');
  f.answers['/channels'] = { channels: [{ id: 'general', name: 'General', agents: null, people: null }], seq: 9 };
  f.say({ type: 'event', seq: 9, at: 9, by: 'user_hana', kind: 'channel_left', ref: 'c1', data: {} });
  await vi.waitFor(() => expect(f.p.view().channels?.channels.map(c => c.id)).toEqual(['general']));
  f.net.down = false; f.net.refuse = { status: 404, error: 'no_channel' };
  f.say({ type: 'hello', role: 'collaborator', admitted: true });
  await vi.waitFor(() => expect(f.p.view().outbox).toMatchObject([{ text: 'our secret', channel: 'c1', ack: { status: 'refused' } }]));
  expect(f.writes.map(w => w.body.channel)).toEqual(['c1', 'c1']);
});

it('keeps a refused message with the reason until it is dismissed', async () => {
  const f = fixture(); await f.start();
  f.net.refuse = { status: 404, error: 'no_channel' };
  await f.p.send('hello', undefined, undefined, 'c9');
  const [m] = f.p.view().outbox;
  expect(m.ack).toEqual({ status: 'refused', error: 'That channel is gone. Choose another one.' });
  f.p.dismiss(m.id);
  expect(f.p.view().outbox).toEqual([]);
  await expect(fixture({ role: 'viewer' }).p.send('hi')).rejects.toThrow('Viewers can read');
});

it('drops a message its writer deleted, also one sent from here whose own event never came', async () => {
  const f = fixture(); await f.start();
  await f.p.send('oops');
  expect(f.p.view().outbox).toMatchObject([{ text: 'oops', ack: { status: 'sent' } }]);
  f.say({ type: 'event', seq: 7, at: 7, by: ME, kind: 'message_deleted', ref: 'general', data: { id: f.writes[0].body.id } });
  f.say({ type: 'event', seq: 8, at: 8, by: 'user_hana', kind: 'message_deleted', ref: 'general', data: { id: 'm1' } });
  await vi.waitFor(() => expect(f.texts()).toEqual(['hush']));
  expect(f.p.view().outbox).toEqual([]);
});

const gone = (seq: number, id: string, by: string) => ({ type: 'event', seq, at: seq, by, kind: 'message_deleted', ref: 'general', data: { id } });
const contexts = (f: ReturnType<typeof fixture>) => f.p.thread().map(e => decodeReply((e as any).context)?.text);
const found = (f: ReturnType<typeof fixture>, words: string) => messageMatches([{ id: 'p', chief: 'AP' } as any], new Map([['p', f.p.thread()]]), words).length;

it("quotes a message by naming it, so its words go from the reply when its writer deletes it", async () => {
  const f = fixture(); await f.start();
  f.say({ type: 'event', ...message(6, 'general', 'the secret') });
  await vi.waitFor(() => expect(found(f, 'the secret')).toBe(1));
  f.net.down = true;
  await f.p.send('Why?', encodeReply({ id: 'm6', source: 'message|m6', from: 'Hana', text: 'the secret' }));
  // What goes to the server, and what this tab keeps to send again, hold none of the quoted words.
  expect(f.writes[0].body).toEqual({ id: expect.any(String), text: 'Why?', channel: 'general', re: 'm6' });
  expect(decodeReply(f.p.view().outbox[0].context)).toEqual({ id: 'm6', source: 'message|m6', from: 'Hana', text: 'the secret' });
  const { id } = f.writes[0].body;
  f.say({ type: 'event', seq: 7, at: 7, by: ME, kind: 'message', ref: 'general', data: { id, text: 'Why?', re: 'm6' } });
  await vi.waitFor(() => expect(contexts(f).at(-1)).toBe('the secret'));
  f.say(gone(8, 'm6', 'user_hana'));
  await vi.waitFor(() => expect(f.texts()).toEqual(['hi', 'hush', 'Why?']));
  expect(JSON.stringify(f.p.thread())).not.toContain('the secret');
  expect(found(f, 'the secret')).toBe(0);
});

it("quotes an agent's answer, one of several to a message, by naming it", async () => {
  const f = fixture(); await f.start();
  f.say({ type: 'event', ...message(6, 'general', 'ask', { to: { member: 'user_hana', agent: 'ada' } }) });
  f.say({ type: 'event', ...message(7, 'general', 'first', { re: 'm6' }, 'ada') });
  f.say({ type: 'event', ...message(8, 'general', 'second', { re: 'm6' }, 'ada') });
  await vi.waitFor(() => expect(f.p.thread().filter(e => e.type === 'reply').map(e => (e as any).file)).toEqual(['server:m7', 'server:m8']));
  await f.p.send('Sure?', encodeReply({ id: 'm6', source: 'reply|m6|server:m8', from: 'ada', text: 'second' }));
  expect(f.writes[0].body).toMatchObject({ text: 'Sure?', re: 'm8' });
  expect(decodeReply(f.p.view().outbox[0].context)).toEqual({ id: 'm6', source: 'reply|m6|server:m8', from: 'ada', text: 'second' });
});

it('shows a reply sent with a copy of the words it quotes without them once they are deleted', async () => {
  const f = fixture(); await f.start();
  const quote = (id: string, text: string) => encodeReply({ id, source: `message|${id}`, from: 'Hana', text });
  f.say({ type: 'event', ...message(6, 'general', `${quote('m1', 'hi')}\n\nHello`, {}, undefined, ME) });
  f.say({ type: 'event', ...message(7, 'general', `${quote('m0', 'the secret')}\n\nWhy?`, {}, undefined, ME) });
  await vi.waitFor(() => expect(f.texts()).toEqual(['hi', 'hush', 'Hello', 'Why?']));
  expect(contexts(f)).toEqual([undefined, undefined, 'hi', "This message was deleted, or isn't loaded here."]);
  expect(JSON.stringify(f.p.thread())).not.toContain('the secret');
});

it('finds the answer an old reply copied, by its words, and drops the copy once it is deleted', async () => {
  const f = fixture(); await f.start();
  const quote = encodeReply({ id: 'm6', source: 'reply|m6|', from: 'ada', text: 'second' });
  f.say({ type: 'event', ...message(6, 'general', 'ask', { to: { member: 'user_hana', agent: 'ada' } }) });
  f.say({ type: 'event', ...message(7, 'general', 'first', { re: 'm6' }, 'ada') });
  f.say({ type: 'event', ...message(8, 'general', 'second', { re: 'm6' }, 'ada') });
  f.say({ type: 'event', ...message(9, 'general', `${quote}\n\nSure?`, {}, undefined, ME) });
  await vi.waitFor(() => expect(decodeReply((f.p.thread().at(-1) as any).context)).toEqual({ id: 'm6', source: 'reply|m6|server:m8', from: 'ada', text: 'second' }));
  f.say(gone(10, 'm8', 'user_hana'));
  await vi.waitFor(() => expect(contexts(f).at(-1)).toBe("This message was deleted, or isn't loaded here."));
  expect(JSON.stringify(f.p.thread())).not.toContain('second');
});

it("finds the answer whose picture an old reply is about, and never quotes the picture's number as words", async () => {
  const f = fixture(); await f.start();
  const picture = (alt: string) => `![${alt}](data:image/png;base64,QUJD)`;
  const about = (alt: string) => encodeReply({ id: 'm6', source: 'reply|m6|', from: 'ada', text: `[Image 1: ${alt}]`, image: 1 });
  f.say({ type: 'event', ...message(6, 'general', 'ask', { to: { member: 'user_hana', agent: 'ada' } }) });
  f.say({ type: 'event', ...message(7, 'general', picture('A'), { re: 'm6' }, 'ada') });
  f.say({ type: 'event', ...message(8, 'general', picture('B'), { re: 'm6' }, 'ada') });
  f.say({ type: 'event', ...message(9, 'general', `${about('B')}\n\n👍`, {}, undefined, ME) });
  await vi.waitFor(() => expect(decodeReply((f.p.thread().at(-1) as any).context)).toEqual({ id: 'm6', source: 'reply|m6|server:m8', from: 'ada', text: '[Image 1]', image: 1, option: 'B' }));
  f.say({ type: 'event', ...message(10, 'general', 'About image 1:\n\nLovely', { re: 'm8' }, undefined, ME) });
  f.say({ type: 'event', ...message(11, 'general', 'Why?', { re: 'm10' }) });
  await vi.waitFor(() => expect(contexts(f).at(-1)).toBe('Lovely'));
});

it('shows the option someone chose from pictures, until the message that offered it is deleted', async () => {
  const f = fixture(); await f.start();
  const picture = (alt: string) => `![${alt}](data:image/png;base64,QUJD)`;
  f.say({ type: 'event', ...message(6, 'general', `${picture('Option A: Light')}\n\n${picture('Option B: The secret plan')}`) });
  await f.p.send('Option B', encodeReply({ id: 'm6', source: 'message|m6', from: 'Hana', text: '[Option B, image 2: The secret plan]', image: 2, option: 'B' }));
  const { id, text, re } = f.writes[0].body;
  expect({ text, re }).toEqual({ text: 'About image 2:\n\nOption B', re: 'm6' });
  const chosen = () => chosenImage(turns(f.p.thread()), 'm6', (f.p.thread().find((e) => e.id === id) as any).author);
  f.say({ type: 'event', seq: 7, at: 7, by: ME, kind: 'message', ref: 'general', data: { id, text, re } });
  await vi.waitFor(() => expect(f.p.view().outbox).toEqual([]));
  expect(chosen()).toEqual({ source: 'message|m6', image: 2, option: 'B' });
  f.say({ type: 'event', seq: 8, at: 8, by: 'user_hana', kind: 'message_deleted', ref: 'general', data: { id: 'm6' } });
  await vi.waitFor(() => expect(chosen()).toBeNull());
  expect(JSON.stringify(f.p.thread())).not.toContain('secret plan');
});

it('keeps which picture of a message a thumbs up is about', async () => {
  const f = fixture(); await f.start();
  await f.p.send('👍', encodeReply({ id: 'm1', source: 'message|m1', from: 'Hana', text: '[Image 2: the secret plan]', image: 2 }));
  const { id, text, re } = f.writes[0].body;
  expect({ text, re }).toEqual({ text: 'About image 2:\n\n👍', re: 'm1' });
  const ref = { id: 'm1', source: 'message|m1', from: 'Hana', text: '[Image 2]', image: 2 };
  const [waiting] = f.p.view().outbox;
  expect([waiting.text, decodeReply(waiting.context)]).toEqual(['👍', ref]);
  f.say({ type: 'event', seq: 7, at: 7, by: ME, kind: 'message', ref: 'general', data: { id, text, re } });
  await vi.waitFor(() => expect(f.texts()).toEqual(['hi', 'hush', '👍']));
  expect(decodeReply((f.p.thread().at(-1) as any).context)).toEqual(ref);
});

it("keeps a message when someone else deletes their own with the same id", async () => {
  const f = fixture(); await f.start();
  await f.p.send('mine');
  const { id } = f.writes[0].body;
  const theirs = (seq: number, at: string) => ({ type: 'event', ...message(seq, 'general', 'theirs', { id: at }, undefined, 'user_rio') });
  f.say(theirs(6, 'm1')); f.say(theirs(7, id));
  await vi.waitFor(() => expect(f.texts()).toEqual(['hi', 'hush', 'theirs', 'theirs']));
  expect(f.p.view().outbox).toMatchObject([{ id, text: 'mine' }]);
  f.say(gone(8, 'm1', 'user_rio')); f.say(gone(9, id, 'user_rio'));
  await vi.waitFor(() => expect(f.texts()).toEqual(['hi', 'hush']));
  expect(f.p.view().outbox).toMatchObject([{ id, text: 'mine' }]);
  f.say(gone(10, 'm1', 'user_hana')); f.say(gone(11, id, ME));
  await vi.waitFor(() => expect(f.texts()).toEqual(['hush']));
  expect(f.p.view().outbox).toEqual([]);
});

it('drops what was said in a channel the person is taken out of', async () => {
  const f = fixture(); await f.start();
  f.answers['/channels'] = { channels: [f.answers['/channels'].channels[0]], seq: 9 };
  f.say({ type: 'event', seq: 9, at: 9, by: 'user_hana', kind: 'channel_left', ref: 'c1', data: {} });
  await vi.waitFor(() => expect(f.texts()).toEqual(['hi']));
});

it('forgets the project, and stops trying, once the person is removed', async () => {
  const f = fixture(); await f.start();
  f.sockets[0].onclose({ code: 4003 });
  expect(f.p.view()).toMatchObject({ removed: true, revoked: true, connected: false, outbox: [], channels: null });
  expect([f.p.thread(), f.p.beads(), f.p.members()]).toEqual([[], [], []]);
  await expect(f.p.send('hi')).rejects.toThrow('no longer lets');
  expect(f.sockets).toHaveLength(1);
});

it('names the server it is on, so the sidebar can say where the project is hosted', async () => {
  const f = fixture(); await f.start();
  expect(f.p.view().server?.at).toBe('yoke.is');
  expect([relayHost('https://relay.example.org'), relayHost('yoke.is'), relayHost('')]).toEqual(['relay.example.org', undefined, undefined]);
});

it('names someone the relay sends with no name, and the person themselves by their own name', async () => {
  const f = fixture();
  f.answers['/members'] = { host: 'user_hana', members: [{ id: 'user_rio', name: '', role: 'collaborator', admitted: true }, { id: ME, name: '', role: 'collaborator', admitted: true }], seq: 5 };
  f.answers['/channels/general/messages'] = { messages: [message(1, 'general', 'hi', {}, undefined, 'user_rio')] };
  await f.start();
  expect(f.p.members().map(m => m.name)).toEqual(['Someone with no name', 'Me Myself']);
  expect(f.p.thread()[0]).toMatchObject({ text: 'hi', author: { name: 'Someone with no name' } });
});

it('reads nothing while waiting for Admit, and everything once let in', async () => {
  const f = fixture({ admitted: false }); await f.start();
  expect(f.texts()).toEqual([]);
  expect(f.p.view().name).toBe('Me Myself');
  f.say({ type: 'hello', role: 'collaborator', admitted: true });
  await vi.waitFor(() => expect(f.texts()).toEqual(['hi', 'hush']));
});

it("puts an agent's answer under the message that asked it, and asks the agent's owner", async () => {
  const f = fixture(); await f.start();
  f.say({ type: 'event', ...message(6, 'general', 'on it', {}, 'ash') });
  await vi.waitFor(() => expect(f.p.status().agents).toMatchObject([{ name: 'ash', owner: { name: 'Hana' } }]));
  await f.p.send('@ash plant', undefined, 'ash');
  expect(f.writes.at(-1)!.body.to).toEqual({ member: 'user_hana', agent: 'ash' });
  f.say({ type: 'event', ...message(7, 'general', 'plant', { to: { member: 'user_hana', agent: 'ash' } }, undefined, ME) });
  f.say({ type: 'event', ...message(8, 'general', 'planted', { re: 'm7' }, 'ash') });
  await vi.waitFor(() => expect(f.p.thread().at(-1)).toMatchObject({ type: 'reply', id: 'm7', is_final: true, text: 'planted' }));
});

it('sends again by itself after a failure, without a reconnect', async () => {
  const f = fixture(); await f.start();
  vi.useFakeTimers();
  try {
    f.net.down = true;
    await f.p.send('first'); await f.p.send('second');
    f.net.down = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.p.view().outbox.map(m => m.ack?.status)).toEqual(['sent', 'sent']);
  } finally { vi.useRealTimers(); }
});

it("asks before taking a refused sign-in for a place that is gone", async () => {
  const f = fixture(); await f.start();
  vi.useFakeTimers();
  try {
    f.net.mine.projects = [{ project: listed.project }];
    f.sockets[0].onclose({ code: 4001 });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(f.sockets).toHaveLength(2);
    expect(f.p.view().removed).toBe(false);
    f.net.mine.projects = [];
    f.sockets[1].onclose({ code: 4001 });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.p.view().removed).toBe(true);
  } finally { vi.useRealTimers(); }
});

it("never sends to one of two agents with the same name", async () => {
  const f = fixture(); await f.start();
  f.say({ type: 'event', ...message(6, 'general', 'a', {}, 'ash') });
  f.say({ type: 'event', ...message(7, 'general', 'b', {}, 'ash', ME) });
  await vi.waitFor(() => expect(f.p.status().agents).toHaveLength(2));
  await f.p.send('@ash plant', undefined, 'ash');
  expect(f.writes).toEqual([]);
  expect(f.p.view().outbox[0].ack).toMatchObject({ status: 'refused', error: expect.stringContaining('Two people here') });
});

it("shows a change at once, and still takes someone else's from just before it", async () => {
  const f = fixture(); await f.start();
  f.net.reply = { id: 't1', seq: 8 };
  await f.p.change('t1', { kind: 'status', status: 'in_progress' });
  expect(f.p.beads()[0]).toMatchObject({ status: 'in_progress' });
  f.say({ type: 'event', seq: 7, at: 7, by: 'user_hana', kind: 'task', ref: 't1', data: { title: 'Plant roses' } });
  f.say({ type: 'event', seq: 8, at: 8, by: ME, kind: 'task', ref: 't1', data: { status: 'in_progress' } });
  await vi.waitFor(() => expect(f.p.beads()[0]).toMatchObject({ title: 'Plant roses', status: 'in_progress' }));
});

it('adds a task once, whole when its event comes', async () => {
  const f = fixture(); await f.start();
  f.net.reply = { id: 't2', seq: 9 };
  expect(await f.p.create('Water')).toBe('t2');
  expect(f.writes.at(-1)).toMatchObject({ path: '/tasks', body: { title: 'Water' } });
  f.say({ type: 'event', seq: 9, at: 9, by: ME, kind: 'task', ref: 't2', data: { title: 'Water', status: 'open', created_at: '2026-12-18T00:00:00Z' } });
  await vi.waitFor(() => expect(f.p.beads().filter(b => b.id === 't2')).toMatchObject([{ created_at: '2026-12-18T00:00:00Z' }]));
});

it('leaves ideas out of the tasks, so the Board counts the same with and without them', async () => {
  const f = fixture(); await f.start();
  const before = f.p.beads();
  expect(before.map(b => b.id)).toEqual(['t1']);
  f.say({ type: 'event', seq: 9, at: 9, by: ME, kind: 'task', ref: 'i1', data: { title: 'Pocket', status: 'open', labels: ['yoke:idea', 'discussion'] } });
  f.say({ type: 'event', seq: 10, at: 10, by: ME, kind: 'task', ref: 't2', data: { title: 'Water', status: 'open', labels: ['idea'] } });
  await vi.waitFor(() => expect(f.p.beads().map(b => b.id)).toEqual(['t1', 't2']));
});

it("keeps the server's own fields when a new task's event beats the answer", async () => {
  const f = fixture(); await f.start();
  f.say({ type: 'event', seq: 9, at: 9, by: ME, kind: 'task', ref: 't2', data: { title: 'Water', status: 'open', priority: 1, labels: ['garden'] } });
  await vi.waitFor(() => expect(f.p.beads()).toHaveLength(2));
  f.net.reply = { id: 't2', seq: 9 };
  await f.p.create('Water');
  expect(f.p.beads().find(b => b.id === 't2')).toMatchObject({ priority: 1, labels: ['garden'] });
});

it('connects again after a minute of silence without waiting for the browser to finish closing the socket', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    const f = fixture(); await f.p.open(); await vi.advanceTimersByTimeAsync(0);
    expect(f.sockets).toHaveLength(1);
    // Its close() never reports back, as on a dead network.
    const pass = async (ms: number) => { f.net.now += ms; await vi.advanceTimersByTimeAsync(ms); };
    await pass(61_000);
    expect(f.sockets).toHaveLength(2);
    f.sockets[1].onopen();
    expect(JSON.parse(f.sockets[1].send.mock.calls[0][0])).toEqual({ type: 'auth', token: 'token', since: 5 });
    f.sockets[0].onclose({ code: 1006 }); await pass(45_000);
    expect(f.sockets).toHaveLength(2);
    // What the given-up socket still says doesn't count as hearing from the new one.
    f.say({ type: 'live', seq: 5 }, f.sockets[0]); await pass(19_000);
    expect(f.sockets).toHaveLength(3);
  } finally { vi.useRealTimers(); }
});

const lease = (over: object = {}) => ({ task: 't1', state: 'leased', user: 'user_hana', node: 'n1', agent: 'app', requester: ME, expires: 9, outcome: null, ...over });
const leaseEvent = (seq: number, kind: string) => ({ type: 'event', seq, at: seq, by: 'user_hana', kind, ref: 't1', data: {} });

it('says who took a task over and when, and follows a Stop until its Mac answers', async () => {
  const f = fixture();
  f.answers['/leases'] = { leases: [lease({ takeover: { at: 700, from: { user: ME, node: 'n2', agent: 'web' } } })], seq: 5 };
  await f.start();
  const mine = () => f.p.view().server!.leases!.t1;
  expect(mine()).toEqual({ agent: 'app', owner: 'Hana', mine: false, state: 'leased', outcome: null, stop: true, allow: false, allowers: ['Me', 'Hana'],
    takeover: { at: 700, from: { agent: 'web', owner: 'Me', mine: true } } });
  f.net.reply = { task: 't1', outcome: null };
  f.answers['/leases'] = { leases: [lease({ state: 'stopping' })], seq: 6 };
  expect(await f.p.lease('t1', 'stop')).toBeNull();
  expect(f.writes.at(-1)!.path).toBe('/tasks/t1/stop');
  expect(mine()).toMatchObject({ state: 'stopping', stop: false, allow: false });
  // Its Mac answers: the event says so, whoever's window this is.
  f.answers['/leases'] = { leases: [lease({ state: 'stopped', outcome: 'unconfirmed' })], seq: 7 };
  f.say(leaseEvent(7, 'stop'));
  await vi.waitFor(() => expect(mine()).toMatchObject({ state: 'stopped', outcome: 'unconfirmed', allow: true }));
  await f.p.lease('t1', 'allow');
  expect(f.writes.at(-1)!.path).toBe('/tasks/t1/allow');
});

it('says a Stop came too late only when the server says so', async () => {
  const f = fixture();
  f.answers['/leases'] = { leases: [lease({ state: 'stopping' }), lease({ task: 't2' })], seq: 5 };
  await f.start();
  f.answers['/leases'] = { leases: [], seq: 9 };
  // The server closes the task between the two.
  f.say({ ...leaseEvent(6, 'lease.done'), data: { agent: 'app' } });
  f.say({ type: 'event', seq: 6, at: 6, by: 'user_hana', kind: 'task', ref: 't1', data: { status: 'closed' } });
  f.say({ ...leaseEvent(7, 'stop'), data: { outcome: 'already_finished' } });
  // Work nobody stopped just ends.
  f.say({ ...leaseEvent(8, 'lease.done'), ref: 't2', data: { agent: 'app' } });
  await vi.waitFor(() => expect(f.p.view().server!.leases).toEqual({ t1: { agent: 'app', owner: 'Hana', mine: false, state: 'done', outcome: 'already_finished', stop: false, allow: false, allowers: [] } }));
  // Opened again, it is new work, whoever closes it next.
  f.say({ type: 'event', seq: 9, at: 9, by: 'user_hana', kind: 'task', ref: 't1', data: { status: 'open' } });
  await vi.waitFor(() => expect(f.p.view().server!.leases).toEqual({}));
});

it('forgets a Stop that came too late once the task is taken again', async () => {
  const f = fixture();
  f.answers['/leases'] = { leases: [lease({ state: 'stopping' })], seq: 5 };
  await f.start();
  f.answers['/leases'] = { leases: [], seq: 9 };
  f.say({ ...leaseEvent(6, 'lease.done'), data: { agent: 'app' } });
  f.say({ ...leaseEvent(7, 'stop'), data: { outcome: 'already_finished' } });
  await vi.waitFor(() => expect(f.p.view().server!.leases).toHaveProperty('t1'));
  f.answers['/leases'] = { leases: [], seq: 10 };
  f.say(leaseEvent(10, 'lease.taken'));
  await vi.waitFor(() => expect(f.p.view().server!.leases).toEqual({}));
});

it('says nothing of a Stop that worked when this tab slept through what came after', async () => {
  const f = fixture();
  f.answers['/leases'] = { leases: [lease({ state: 'stopping' })], seq: 5 };
  await f.start();
  // Stopped, allowed again, taken by another agent and finished: one read takes in all of it.
  f.answers['/leases'] = { leases: [], seq: 10 };
  f.say({ ...leaseEvent(6, 'stop'), data: { outcome: 'cancelled' } });
  for (const [seq, kind] of [[7, 'stop.lifted'], [8, 'lease.taken'], [10, 'lease.done']] as const) f.say({ ...leaseEvent(seq, kind), data: { agent: 'web' } });
  await vi.waitFor(() => expect(f.p.view().server!.leases).toEqual({}));
  f.say({ type: 'event', seq: 11, at: 11, by: 'user_hana', kind: 'task', ref: 't1', data: { title: 'Last' } });
  await vi.waitFor(() => expect(f.p.beads()[0].title).toBe('Last'));
  expect(f.p.view().server!.leases).toEqual({});
});

it('asks for the events from before the leases it read, when they are the oldest', async () => {
  const f = fixture();
  f.answers['/leases'] = { leases: [], seq: 4 };
  await f.start(); f.sockets[0].onopen();
  expect(JSON.parse(f.sockets[0].send.mock.calls[0][0])).toMatchObject({ since: 4 });
});

it('keeps what it knows of a Stop when the leases can\'t be read', async () => {
  const f = fixture();
  f.answers['/leases'] = { leases: [lease({ state: 'stopping' })], seq: 5 };
  await f.start();
  const failed = Promise.reject(new Error('offline')); failed.catch(() => {});
  f.answers['/leases'] = failed;
  f.net.reply = { task: 't1', outcome: null };
  await f.p.lease('t1', 'stop');
  expect(f.p.view().server!.leases!.t1.state).toBe('stopping');
});

it('reads the leases again when someone leaves, and forgets them once this person does', async () => {
  const f = fixture();
  f.answers['/leases'] = { leases: [lease({ state: 'board' })], seq: 5 };
  await f.start();
  f.answers['/leases'] = { leases: [lease({ state: 'board', outcome: 'unconfirmed' })], seq: 6 };
  f.say({ type: 'event', seq: 6, at: 6, by: 'user_hana', kind: 'member', ref: 'user_x', data: {} });
  await vi.waitFor(() => expect(f.p.view().server!.leases!.t1.outcome).toBe('unconfirmed'));
  f.p.stop();
  expect(f.p.view().server!.leases).toEqual({});
});

it('reads the leases once for all the events that read already takes in', async () => {
  const f = fixture(); await f.start();
  const asked = () => f.reads.filter(r => r === '/leases').length, before = asked();
  f.answers['/leases'] = { leases: [lease()], seq: 20 };
  for (let seq = 6; seq <= 20; seq++) f.say(leaseEvent(seq, 'lease.taken'));
  f.say({ type: 'live', seq: 21 });
  await vi.waitFor(() => expect(f.p.view().server!.leases).toHaveProperty('t1'));
  // Something after them has been taken in too.
  f.say({ type: 'event', seq: 22, at: 22, by: 'user_hana', kind: 'task', ref: 't1', data: { title: 'Last' } });
  await vi.waitFor(() => expect(f.p.beads()[0].title).toBe('Last'));
  expect(asked() - before).toBe(1);
});

it.each([
  ['the person who added it, on someone else\'s Mac', { requester: ME, user: 'user_hana' }, 'collaborator', true, true, ['Me', 'Hana']],
  ['the agent\'s owner', { requester: 'user_hana', user: ME }, 'collaborator', true, true, ['Hana', 'Me']],
  ['someone else', { requester: 'user_hana', user: 'user_hana' }, 'collaborator', false, false, ['Hana']],
  ['a Viewer who added it before', { requester: ME, user: 'user_hana' }, 'viewer', false, false, ['Hana']],
  ['someone else once both have left', { requester: 'user_x', user: 'user_y' }, 'collaborator', false, false, ['Hana']],
])('offers Stop and Allow again as the server allows them: %s', async (_who, by, role, stop, allow, allowers) => {
  const f = fixture({ role: role as Listed['role'] });
  f.answers['/members'].members[1].role = role;
  f.answers['/leases'] = { leases: [lease(by), lease({ ...by, task: 't2', state: 'stopped', outcome: 'cancelled' }), lease({ ...by, task: 't3', state: 'board' }), lease({ ...by, task: 't4', state: 'board', outcome: 'cancelled' })], seq: 5 };
  await f.start();
  const l = f.p.view().server!.leases!;
  expect([l.t1.stop, l.t2.allow, l.t3.stop]).toEqual([stop, allow, stop]);
  expect([l.t1.allow, l.t2.stop, l.t3.allow, l.t4.stop]).toEqual([false, false, false, false]);
  expect(l.t2.allowers).toEqual(allowers);
});

it('lets the project\'s creator allow stopped work once nobody else can', async () => {
  const f = fixture();
  f.answers['/members'].host = ME;
  f.answers['/leases'] = { leases: [lease({ requester: 'user_x', user: 'user_y', state: 'stopped', outcome: 'unconfirmed' }), lease({ task: 't2', requester: 'user_x', user: 'user_y' })], seq: 5 };
  await f.start();
  expect(f.p.view().server!.leases).toMatchObject({ t1: { allow: true, allowers: ['Me'] }, t2: { stop: false } });
});

it('opens a project on a relay that has no leases, and says why a Stop was refused', async () => {
  const f = fixture();
  delete f.answers['/leases'];
  await f.start(); f.sockets[0].onopen();
  expect(JSON.parse(f.sockets[0].send.mock.calls[0][0])).toMatchObject({ since: 5 });
  expect(f.p.view().server!.leases).toEqual({});
  f.net.refuse = { status: 403, error: 'not_yours' };
  await expect(f.p.lease('t1', 'stop')).rejects.toMatchObject({ message: 'Only the person who added this task, or whose agent has it, can do that.' });
});

it('keeps the newer list when an older read answers after it', async () => {
  const f = fixture(); await f.start();
  let answer!: (list: object) => void;
  f.answers['/leases'] = new Promise<object>(done => { answer = done; });
  f.net.reply = { task: 't1', outcome: null };
  const before = f.reads.length;
  // The read after this Stop answers last, from before the Mac did.
  const stop = f.p.lease('t1', 'stop');
  await vi.waitFor(() => expect(f.reads.slice(before)).toEqual(['/leases']));
  f.answers['/leases'] = { leases: [lease({ state: 'stopped', outcome: 'cancelled' })], seq: 7 };
  f.say(leaseEvent(7, 'stop'));
  await vi.waitFor(() => expect(f.p.view().server!.leases!.t1.state).toBe('stopped'));
  answer({ leases: [lease({ state: 'stopping' })], seq: 6 });
  await stop;
  expect(f.p.view().server!.leases!.t1.state).toBe('stopped');
});

it('tells a person\'s two Macs apart in a takeover', async () => {
  const f = fixture();
  f.answers['/leases'] = { leases: [lease({ takeover: { at: 700, from: { user: 'user_hana', node: 'n2', agent: 'app' } } })], seq: 5 };
  await f.start();
  expect(f.p.view().server!.leases!.t1.takeover!.from).toEqual({ agent: 'app', owner: 'Hana', mine: false, otherMac: true });
});

it('asks for a lease event again when the read it called for failed', async () => {
  const f = fixture(); await f.start(); f.sockets[0].onopen();
  const failed = Promise.reject(new Error('offline')); failed.catch(() => {});
  f.answers['/leases'] = failed;
  f.say(leaseEvent(6, 'lease.taken'));
  await vi.waitFor(() => expect(f.sockets[0].close).toHaveBeenCalled());
});
