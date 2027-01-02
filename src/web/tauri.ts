import { BrowserStore, RoomChangedError, joinOut, sameJoin, type RoomRecord } from './store';
import { GuestRoom, parseLink, type GuestEnv } from './guest';
import { newSecret } from './keywrap';
import { checkInAges, itemContent, latestPictures, listedItems, picturesProblem } from './library';
import { ApiError, ProjectApi, ServerProject, UNNAMED, OPENS_LATER, JOINED_AGAIN, onMacOf, type Listed, type MyProjects } from './project';
import { notAtDomain } from '../serverProjectLogic';
import { namesHelp } from '../help';

/** sessionStorage: the server project this tab last had open, for a reload. */
const LAST = 'yoke.web.project';
const LIST_FRESH = 30_000;
const LIST_WAIT = 3_000;
/** The longest a leave waits before it can send, while sign-in is unavailable. */
const LEAVE_WAIT = 2_000;
/** The longest a leave waits for the answer to a request to join. */
const JOIN_WAIT = 3_000;
const STILL_OUT = { kind: 'failed', message: 'Yoke is still waiting to hear if you joined this project. Try leaving again in a moment.' };
import { numberedEvents } from './channels';
import { nthPicture, referPictures } from './roomImages';
import { spelled } from '../spelledName';
import { showBanner, type WebBanner } from './attention';
import { mergeQueue, queueRefusal } from './library';
/** The transport boundary; the shell injects sign-in and confirmation UI. A command reaches it last:
 *  the shell's invoke in `src/web/main.ts` answers some first (`set_badge`, `open_url`), then the
 *  client in `src/web/client.ts` (`auth_*`), so wire and test a command in the layer that answers it. */
export function createGuestBridge(store: BrowserStore, env: GuestEnv, sub: () => string, relay: string, trusted: string[],
  channel = typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('yoke-room-forgotten') : undefined) {
  let room: GuestRoom | null = null;
  /** The server project on screen, instead of `room`. */
  let server: ServerProject | null = null;
  /** The browser incarnation present when that server view opened, not one joined since. */
  let serverCopy: RoomRecord | undefined;
  const api = new ProjectApi(env, relay);
  let mine: { person: string; at: number; list: MyProjects } | null = null;
  let asking: { person: string; until: number; done: Promise<boolean> } | null = null;
  /** The room a try at making a project made before it failed, so trying again finishes that one. */
  let creating: { person: string; room: string } | null = null;
  /** This person's server projects and invites, as last read when the server doesn't answer. It never
   *  holds up the window for longer than LIST_WAIT: the projects kept in this browser open without it. */
  async function listMine(person: string): Promise<MyProjects & { failed?: boolean }> {
    if (!person) return { projects: [], invites: [] };
    const asked = askMine(person);
    if (!asked) return kept(person);
    const { done, until } = asked;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ok = await Promise.race([done, new Promise<false>(r => { timer = setTimeout(() => r(false), Math.max(0, until - Date.now())); })]);
    clearTimeout(timer);
    return sub() === person ? { ...kept(person), ...((!ok || mine?.list.incomplete) && { failed: true }) } : { projects: [], invites: [] };
  }
  const kept = (person: string): MyProjects => (mine?.person === person ? mine.list : { projects: [], invites: [] });
  /** The request for the list, started or already under way; null while the one held is fresh. */
  function askMine(person: string) {
    if (mine?.person === person && env.now() - mine.at < LIST_FRESH) return null;
    if (asking?.person !== person) {
      const ask = asking = { person, until: Date.now() + LIST_WAIT, done: api.mine().then(list => {
        // Asked before a join or a sign-out since: what it says is out of date.
        if (asking !== ask || !Array.isArray(list.projects) || !Array.isArray(list.invites)) return false;
        // A project that couldn't answer keeps the line it had.
        const had = list.incomplete ? kept(person).projects.filter(p => !list.projects.some(x => x.project === p.project)) : [];
        mine = { person, at: env.now(), list: { ...list, projects: [...list.projects, ...had] } };
        return true;
      }).catch(() => false).finally(() => { if (asking === ask) asking = null; }) };
    }
    return asking;
  }
  /** The name of the person whose Mac `id` is on: as their Yoke shares it with the agents, else as the
   *  server lists the project, since a Yoke whose swarm isn't open sends no agents. */
  const ownerOf = (record: RoomRecord | undefined): string => {
    const sent = (record?.agents as { host?: { name?: unknown } } | undefined)?.host?.name;
    if (typeof sent === 'string' && sent.trim()) return sent;
    return (record && mine?.person === sub() && mine.list.projects.find(p => p.project === record.room)?.host?.trim()) || '';
  };
  /** A joined project that knows its owner by the listed name until their Yoke shares it. */
  class JoinedRoom extends GuestRoom {
    sharedHost() { const name = ownerOf(this.record); return super.sharedHost() ?? (name ? { name, photo: null } : null); }
  }
  /** Reads the list again for the owner of a project just opened, and draws it once it is in. */
  const learnOwner = (r: GuestRoom) => {
    if (ownerOf(r.record)) return;
    void askMine(r.sub)?.done.then(() => { if (room === r && ownerOf(r.record)) emit('guest-changed'); });
  };
  let opening = 0;
  async function openServer(listed: Listed, person: string) {
    if (server?.id === listed.project && server.sub === person && !server.view().removed) return server;
    const turn = ++opening;
    const copy = (await store.rooms(person)).find(r => r.room === listed.project);
    const name = (await store.snapshot()).record?.name ?? '';
    const opened: ServerProject = new ServerProject(api, { id: person, name }, listed, { ...env, changed: () => { if (server === opened) { env.changed(); emit('guest-changed'); } } });
    await opened.open();
    if (sub() !== person) { opened.stop(); throw { kind: 'auth', message: 'Your browser account changed. Try again.' }; }
    // Another project was opened meanwhile: that one is on screen.
    if (turn !== opening) { opened.stop(); if (server?.id === listed.project && server.sub === person) return server; throw { kind: 'project', message: 'Another project was opened.' }; }
    server?.stop(); server = opened; serverCopy = copy;
    if (room?.record.secret) recoveries.set(room.record.room, room); else room?.stop();
    room = null;
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(LAST, listed.project);
    return opened;
  }
  /** What the window asks of the server project on screen. */
  async function onServer(p: ServerProject, cmd: string, args: Record<string, any>, copy?: RoomRecord): Promise<unknown> {
    switch (cmd) {
      case 'guest_view': return p.view();
      case 'chat_history': return p.thread();
      case 'chat_poll': case 'chat_outbox': return { events: p.thread(), errors: [], agent_requests: [], cursor: null, full: true };
      case 'chat_send':
        if (args.steer) throw { kind: 'not_in_browser', message: "A steer can't go from the browser. Press Send to send it as a message." };
        await p.send(args.text, args.context, args.cook, args.channel);
        return null;
      case 'guest_dismiss': p.dismiss(args.msg); return undefined;
      case 'kitchen_status': return p.status();
      case 'beads_list': return p.beads();
      case 'has_beads': return p.beads().length > 0;
      case 'bead_show': return p.bead(args.bead);
      case 'bead_comments': return (await p.bead(args.bead)).comments;
      case 'bead_create': return p.create(args.title, args.kind);
      case 'bead_write': return p.change(args.bead, args.write);
      case 'bead_set_priority': return p.change(args.bead, { kind: 'priority', priority: args.priority });
      case 'guest_members': return p.members();
      case 'server_invites': return p.invites();
      case 'server_invite': return p.write('POST', '/invites', { email: args.email, role: args.role });
      case 'server_withdraw': await p.call('DELETE', `/invites/${args.invite}`); return undefined;
      case 'server_admit': await p.admit(args.member); return undefined;
      case 'server_remove': await p.remove(args.member); return undefined;
      case 'server_stop_task': return p.lease(args.bead, 'stop');
      case 'server_allow_task': await p.lease(args.bead, 'allow'); return undefined;
      case 'room_task_changes': return null;
      case 'guest_leave': {
        const { removed, revoked } = p.view();
        // Capture the join before the access token can wait or another device joins again.
        const membership = p.membership();
        if (copy) await joinAnswered(p.sub, copy);
        if (!removed) {
          try {
            await p.leave(membership, async () => {
              if (await joinedAgain(p.sub, p.id, copy)) {
                const current = (await store.rooms(p.sub)).find(r => r.room === p.id);
                await p.refreshMembership(current?.membership);
                if (server === p) serverCopy = current;
                throw { kind: 'failed', message: JOINED_AGAIN };
              }
              if (!await store.valid(p.sub) || sub() !== p.sub) throw { kind: 'auth', message: 'Your browser account changed. Try again.' };
            });
          } catch (e) {
            if (e instanceof ApiError && e.code === 'joined_again') throw { kind: 'failed', message: JOINED_AGAIN };
            throw e;
          }
        }
        if (server === p) server = null;
        p.stop(); mine = null;
        // A join another tab made meanwhile stays, and so does what the tabs show of it.
        if (!await joinedAgain(p.sub, p.id, copy)) channel?.postMessage({ project: p.id, person: p.sub, revoked });
        await dropSaved(p.sub, copy, revoked);
        return undefined;
      }
      default: throw { kind: 'not_in_browser', message: 'This is not available in the browser. Use Yoke for Mac.' };
    }
  }
  const recoveries = new Map<string, GuestRoom>();
  const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
  const emit = (name: string, payload?: unknown) => listeners.get(name)?.forEach(fn => fn({ payload }));
  const matchesRoom = (id: unknown) => id == null || id === room?.record.room;
  const commandRoom = (id: unknown) => {
    if (!matchesRoom(id)) throw { kind: 'room_changed', message: 'The project changed. Open the intended project and try again.' };
    return room;
  };
  let unheard: { room: string } | null = null;
  const forgotten = (id: string, joinId?: string) => {
    const open = room?.record.room === id ? room : recoveries.get(id);
    if (open && open.record.join_id !== joinId) return;
    if (open === room) room = null;
    open?.stop();
    recoveries.delete(id);
    // A saved join can be refused while the page still starts, so the reason waits for its listener.
    const gone = { room: id, ...(open?.refused && { why: open.refused }) };
    if ('why' in gone && !listeners.get('guest-forgotten')?.size) unheard = gone; else emit('guest-forgotten', gone);
    emit('guest-changed');
  };
  /** Removes the copy kept here from when a project was on a Mac, or it would be listed again once
   *  the server stops listing it. */
  async function dropSaved(person: string, saved?: RoomRecord, revoked = false) {
    if (!saved) return;
    try {
      const { room, join_id } = await store.removeRoom(person, saved);
      const pending = recoveries.get(saved.room);
      if (pending && sameJoin(pending.record, saved)) { pending.stop(); recoveries.delete(saved.room); }
      channel?.postMessage({ room, join_id, revoked });
    } catch (error) {
      // Another tab removed it first, or joined again since: that one stays.
      if (!(error instanceof RoomChangedError)) throw error;
    }
  }
  const roomEnv = (person: string): GuestEnv => ({
    ...env,
    changed: () => { env.changed(); emit('guest-changed'); },
    canvasChanged: source => { if (room === source && sub() === person) emit('guest-canvas'); },
    stale: () => { if (sub() === person) env.stale(); },
    forgotten: (id, joinId) => { if (sub() === person) forgotten(id, joinId); },
    // A background recovery that settled has nothing left to do until the person opens that project.
    joined: source => {
      if (source === room || recoveries.get(source.record.room) !== source) return;
      recoveries.delete(source.record.room); source.stop(); emit('guest-changed');
    },
  });
  /** The person left a server project in another tab, or that tab cleared away one they were taken out of (`revoked`). */
  const leftElsewhere = (id: string, revoked: boolean) => {
    // With it open, this tab finds out for itself and says why it's gone.
    if (revoked && server?.id === id) return;
    // A copy this tab has open from when the project was on a Mac closes with the message about that copy.
    if (room?.record.room === id) return;
    if (server?.id === id) { server.stop(); server = null; }
    // The list held, or on its way, can be from before the leave.
    mine = null; asking = null;
    emit('guest-forgotten', { room: id });
    emit('guest-changed');
  };
  /** Each saved message that holds pictures, as the window gets it: a refresh reads the whole thread
   *  again, and the host's app never changes what it numbered. */
  const referred = new Map<string, Record<string, any>>();
  function windowCopy(record: RoomRecord, n: number, event: Record<string, any>) {
    const key = JSON.stringify([record.room, record.join_id, n, event.text?.length, event.context?.length]);
    const had = referred.get(key);
    if (had) return { ...event, ...had };
    const { text, context } = referPictures(event, record.room, n);
    if (text === event.text && context === event.context) return event;
    const swapped = { ...(text !== undefined && { text }), ...(context !== undefined && { context }) };
    referred.set(key, swapped);
    return { ...event, ...swapped };
  }
  /** The picture a reference in `record`'s thread names. It reads only what that thread shows: a
   *  message can name any project here, or a channel this person can't read. */
  function picture(record: RoomRecord | undefined, reference: string) {
    const named = /^yoke-image:([A-Za-z0-9]+)\.(\d+)\.(\d+)\./.exec(reference);
    const event = record && named?.[1] === record.room && numberedEvents(record).find(([n]) => n === Number(named[2]))?.[1];
    const data = event && nthPicture(event, Number(named![3]));
    if (!data) throw { kind: 'invalid', message: "That image isn't in this project." };
    return data;
  }
  const thread = (record: RoomRecord | undefined) => numberedEvents(record)
    .map(([n, said]) => {
      const event = windowCopy(record!, n, said) as { type?: string; to?: string; author?: { role?: string; name?: string } };
      const name = ownerOf(record);
      const named = event.author?.role === 'host' && name ? { ...event, author: { ...event.author, name } } : event;
      return named.type === 'sent' ? { ...named, to: record?.room } : named;
    });
  const drop = () => { unheard = null; server?.stop(); server = null; mine = null; asking = null; room?.stop(); room = null; for (const pending of recoveries.values()) pending.stop(); recoveries.clear(); referred.clear(); emit('guest-changed'); };
  async function openStored(record: GuestRoom['record'], person: string, select = true, wait = true) {
    if (!trusted.includes(record.relay)) throw new Error('This project uses an untrusted server. Ask the owner for a new link.');
    if (room && room.sub === person && sameJoin(room.record, record)) return room;
    let opened = recoveries.get(record.room);
    if (opened && !sameJoin(opened.record, record)) { opened.stop(); recoveries.delete(record.room); opened = undefined; }
    const fresh = !opened;
    if (!opened) { opened = new JoinedRoom(store, person, record, roomEnv(person)); recoveries.set(record.room, opened); }
    if (select) {
      if (room?.record.secret) recoveries.set(room.record.room, room); else room?.stop();
      ++opening; server?.stop(); server = null;
      room = opened; recoveries.delete(record.room);
    }
    if (fresh) { const connecting = opened.connect(); if (wait) await connecting; }
    return opened;
  }
  /** Starts each pending join's recovery without waiting on its sign-in token or socket. */
  async function recoverPending() {
    const person = sub();
    for (const record of await store.rooms(person)) if (record.secret && trusted.includes(record.relay)) await openStored(record, person, !room, false);
  }
  /** Whether another tab has joined project `id` again since the person began to leave it. `left` is
   *  this browser's copy from then. A new join is saved here before the relay hears of it. */
  async function joinedAgain(person: string, id: string, left?: RoomRecord) {
    const saved = (await store.rooms(person)).find(r => r.room === id);
    return !!saved && saved.join_id !== left?.join_id;
  }
  const keepWhileOut = (saved: RoomRecord) => { if (joinOut(saved, env.now())) throw STILL_OUT; };
  /** `record` as it is saved once no request to join is out: the relay could take a leave before one. */
  async function joinAnswered(person: string, record: RoomRecord) {
    for (const until = Date.now() + JOIN_WAIT; ; await new Promise(r => setTimeout(r, 100))) {
      const saved = (await store.rooms(person)).find(r => sameJoin(r, record));
      if (!saved || !joinOut(saved, env.now())) return saved;
      if (Date.now() >= until) throw STILL_OUT;
    }
  }
  /** The relay takes out someone still waiting, or let in to a project on the server. For one let in to
   *  a project on its owner's Mac it changes nothing. */
  async function notifyLeave(person: string, record: RoomRecord, sending: () => void) {
    const { relay, room, member, tries } = record;
    const membership = record.membership;
    if ((!member && !tries) || sub() !== person) return;
    const token = await env.token();
    if (!await store.valid(person) || await joinedAgain(person, room, record) || sub() !== person) return;
    sending();
    const response = await env.fetch(`${relay}/api/rooms/${room}/leave`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ membership }), keepalive: true, signal: AbortSignal.timeout(15_000) });
    if (response.status === 409) {
      const answer = await response.json().catch(() => ({}));
      if (answer.error === 'joined_again') throw new ApiError('joined_again', true, false,
        typeof answer.membership === 'string' || answer.membership === null ? answer.membership : undefined);
    }
    if (!member && !response.ok) throw STILL_OUT;
  }
  function verifyRooms(records: RoomRecord[]) {
    for (const open of [room, ...recoveries.values()]) {
      if (open && !records.some(saved => sameJoin(saved, open.record))) forgotten(open.record.room, open.record.join_id);
    }
  }
  async function check() {
    const person = sub();
    if (!await store.valid(person)) { drop(); env.stale(); return; }
    // Run when the person comes back to this tab, maybe from one that leaves no marks of what it changed.
    const records = await store.rooms(person, true);
    if (person === sub()) verifyRooms(records);
  }
  if (channel) channel.onmessage = ({ data }) => {
    if (typeof data?.project === 'string') { if (data.person && data.person === sub()) leftElsewhere(data.project, data.revoked === true); return; }
    if (typeof data?.room !== 'string' || (data.join_id !== undefined && typeof data.join_id !== 'string')) return;
    const person = sub();
    void store.rooms(person, true).then(records => {
      if (sub() !== person || !person) return;
      const open = room?.record.room === data.room ? room : recoveries.get(data.room);
      const saved = records.find(record => record.room === data.room);
      if (saved && saved.join_id === data.join_id) return;
      if (saved && !(open && open.record.join_id === data.join_id)) return;
      // Taken out of a project this tab has open on the server: it finds out for itself, as in `leftElsewhere`.
      if (data.revoked === true && server?.id === data.room) { recoveries.get(data.room)?.stop(); recoveries.delete(data.room); return; }
      forgotten(data.room, data.join_id);
    }).catch(() => {});
  };
  const lifecycle = () => void check();
  if (typeof window !== 'undefined') { window.addEventListener('pageshow', lifecycle); document.addEventListener('visibilitychange', lifecycle); }
  async function invoke<T = unknown>(cmd: string, args: Record<string, any> = {}): Promise<T> {
    let result: unknown;
    const person = sub();
    if ((room && room.sub !== person) || (server && server.sub !== person)) drop();
    const records = await store.rooms(person);
    if (person !== sub()) throw { kind: 'auth', message: 'Your browser account changed. Try again.' };
    if (room && !records.length && !await store.valid(person)) {
      if (person === sub()) { drop(); env.stale(); }
      throw { kind: 'auth', message: 'Log in again.' };
    }
    verifyRooms(records);
    /** A room this browser holds the key to, on a relay it goes to. */
    const keyHere = (id: string) => records.some(saved => saved.room === id && saved.member && !saved.secret && trusted.includes(saved.relay));
    const requested = args.id == null || args.id === room?.record.room ? room?.record
      : records.find(saved => saved.room === args.id && saved.member && !saved.secret && trusted.includes(saved.relay));
    const need = <T>(snapshot: T | undefined, kind: string) => {
      if (snapshot === undefined) throw { kind: 'not_ready', message: `This project hasn't sent its ${kind} to this browser yet.` };
      return snapshot;
    };
    const global = ['app_mode', 'guest_join', 'guest_open', 'list_projects', 'web_invites', 'web_accept_invite', 'web_create_project', 'relay_up', 'stop_state', 'agent_aliases', 'log_ui', 'notify', 'set_title'];
    if (server && !global.includes(cmd) && (args.id == null || args.id === server.id)) {
      const open = server, copy = serverCopy;
      return await onServer(open, cmd, args, copy) as T;
    }
    switch (cmd) {
      case 'app_mode': {
        // As the Mac app does, open on a project: the one this tab had open, else the first. An invite waiting shows above it.
        if (!room && !server && !args.stay) {
          const { projects } = await listMine(person);
          const last = typeof sessionStorage === 'undefined' ? null : sessionStorage.getItem(LAST);
          const here = projects.filter(p => p.onServer !== false);
          const first = here.find(p => p.project === last) ?? here.find(p => p.admitted);
          if (first) await openServer(first, person).catch(() => {});
        }
        const open = server?.view() ?? room?.view();
        result = { mode: 'guest', rooms: open ? [open] : [] }; break;
      }
      case 'web_invites': {
        const { invites, failed, uncounted } = await listMine(person);
        result = { invites, failed: !!failed, ...(uncounted && { uncounted }) }; break;
      }
      case 'web_accept_invite': {
        const { invites, failed } = await listMine(person);
        const invite = invites.find(i => i.project === args.project);
        if (!invite) throw { kind: 'project', message: failed ? "Yoke couldn't read your invites just now. Try again." : 'This invite was withdrawn or has run out. Ask for a new one.' };
        const { role, admitted, membership } = await api.join(invite.project, invite.domain).catch((e: unknown) => {
          throw e instanceof ApiError && e.code === 'not_at_domain' && invite.domain ? { kind: 'project', message: notAtDomain(invite.domain) } : e;
        });
        if (sub() !== person) throw { kind: 'auth', message: 'Your browser account changed. Try again.' };
        // What the server just said goes in the list as it is: asking again could answer late, or from before.
        const { domain: _through, ...listed } = invite;
        const joined: Listed = { ...listed, role, admitted, membership };
        asking = null;
        const had = mine?.person === person ? mine.list : { projects: [], invites: [] };
        const others = <T extends { project: string }>(list: T[]) => list.filter(p => p.project !== invite.project);
        mine = { person, at: env.now(), list: { projects: [...others(had.projects), joined], invites: others(had.invites) } };
        result = (await openServer(joined, person)).view(); break;
      }
      case 'web_create_project': {
        const name = String(args.name ?? '').trim();
        if (!person) throw { kind: 'auth', message: 'Sign in to make a project on yoke.is.' };
        if (!name) throw { kind: 'project', message: 'Give the project a name.' };
        if (namesHelp(name)) throw { kind: 'project', message: `${name} is used by Yoke's Help: choose another name.` };
        const made = await api.create(name, creating?.person === person ? creating.room : undefined, room => { creating = { person, room }; });
        creating = null;
        if (sub() !== person) throw { kind: 'auth', message: 'Your browser account changed. Try again.' };
        const listed: Listed = { project: made, name, role: 'owner', admitted: true, host: (await store.snapshot()).record?.name ?? '' };
        asking = null;
        const had = mine?.person === person ? mine.list : { projects: [], invites: [] };
        mine = { person, at: env.now(), list: { ...had, projects: [...had.projects.filter(p => p.project !== made), listed] } };
        result = (await openServer(listed, person)).view(); break;
      }
      case 'guest_join': {
        const link = parseLink(args.link, relay, trusted, true);
        // A saved join finishes by itself on the next load, so none is saved until the sign-in works.
        if (!records.some(saved => saved.room === link.room && saved.member && !saved.secret)) await env.token();
        if (person !== sub()) throw { kind: 'auth', message: 'Your browser account changed. Try again.' };
        const { record, existing } = await store.stageJoin(person, { ...link, ...(link.key_token ? { key_ask: newSecret() } : {}), name: String(args.name ?? '') });
        if (existing) {
          // A pending POST may have landed: hello recovers it before any retry of the invite.
          const opened = await openStored(record, person);
          // A list read while the join was pending doesn't have the project yet.
          asking = null; if (mine) mine.at = -Infinity;
          learnOwner(opened); result = opened.view(); break;
        }
        const joined = new JoinedRoom(store, person, record, roomEnv(person));
        // Redeem without touching an existing room or its live connection on refusal.
        await joined.redeem();
        if (person !== sub()) throw { kind: 'auth', message: 'Your browser account changed. Try again.' };
        drop(); room = joined;
        await room.connect(); learnOwner(joined); result = joined.view(); break;
      }
      case 'guest_open': {
        const record = records.find(r => r.room === args.room && r.member && !r.secret);
        // One kept here opens without waiting to hear whether it has moved to the server since.
        const listed = (record && mine?.person === person ? mine.list : record ? null : await listMine(person))?.projects.find(p => p.project === args.room);
        if (listed && listed.onServer !== false) { result = (await openServer(listed, person)).view(); break; }
        if (listed && !keyHere(listed.project)) throw { kind: 'project', message: `This project is still on ${onMacOf(listed.host)}. It opens fully here once it moves to Yoke's server.` };
        if (!record) throw new Error('This browser no longer has the key to this project. Ask the owner for a new link.');
        const opened = await openStored(record, person);
        learnOwner(opened); result = opened.view(); break;
      }
      case 'guest_view': result = room?.view() ?? null; break;
      case 'guest_canvas_take': {
        result = commandRoom(args.id)?.takeCanvas() ?? { parts: [], resync: false, cursors: [] };
        break;
      }
      case 'guest_canvas_send': {
        await commandRoom(args.id)?.sendCanvas(args.parts);
        break;
      }
      case 'guest_canvas_cursor': {
        await commandRoom(args.id)?.sendCanvasCursor(args.cursor);
        break;
      }
      case 'list_projects': {
        const listedNow = (await listMine(person)).projects;
        // One still on a Mac whose room key this browser holds opens through that key, as before.
        const projects = listedNow.filter(p => p.onServer !== false || !keyHere(p.project));
        const here = new Set(projects.map(p => p.project));
        // A project moved to the server is opened there, even if this browser still holds its old room key.
        result = [...projects.map(p => p.onServer === false
            ? { id: p.project, name: p.name || `Project on ${onMacOf(p.host)}`, folder: '', kitchen: { host: onMacOf(p.host), name: 'kitchen' }, chief: '', subtitle: OPENS_LATER, remote_agent: null, improving: false, on_mac: true as const }
            : { id: p.project, name: (server?.id === p.project ? server.listed.name : p.name) || UNNAMED, folder: '', kitchen: { host: 'the server', name: 'kitchen' }, chief: '', subtitle: p.host ? `${spelled(p.host)}'s project` : '', remote_agent: null, improving: false }),
          ...records.filter(r => r.member && !r.secret && !here.has(r.room) && trusted.includes(r.relay)).map(r => ({ id: r.room, name: r.projectName || 'Shared project', folder: '', kitchen: { host: ownerOf(r) ? onMacOf(ownerOf(r)) : "the owner's Mac", name: 'kitchen' }, chief: (r.agents as any)?.chief ?? '', subtitle: '', remote_agent: null, improving: false }))]; break;
      }
      case 'guest_leave': {
        const leaving = commandRoom(args.id);
        if (!leaving) break;
        try {
          const snapshot = await joinAnswered(leaving.sub, leaving.record);
          if (!snapshot) throw new RoomChangedError();
          leaving.record = snapshot;
          // Asked to join, and never heard: only the relay's word says they are off its list.
          const unheard = !snapshot.member && !!snapshot.tries;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const refused = await Promise.race([
            notifyLeave(leaving.sub, snapshot, () => clearTimeout(timer)).then(() => null, error => error),
            new Promise<unknown>(r => { timer = setTimeout(() => r(unheard ? STILL_OUT : null), LEAVE_WAIT); }),
          ]);
          clearTimeout(timer);
          if (refused instanceof ApiError && refused.code === 'joined_again') {
            let membership = refused.membership;
            if (membership === undefined) {
              try { membership = (await new ProjectApi(env, snapshot.relay).call('GET', `/${snapshot.room}/members`)).membership; } catch { /* An older relay may not let someone waiting read it. */ }
            }
            if (membership !== undefined) {
              try { leaving.record = await store.updateRoom(leaving.sub, snapshot, r => { r.membership = membership ?? ''; }); }
              catch (e) { if (!(e instanceof RoomChangedError)) throw e; }
            }
            throw { kind: 'failed', message: JOINED_AGAIN };
          }
          if (refused && unheard) throw STILL_OUT;
          const record = await store.removeRoom(leaving.sub, leaving.record, keepWhileOut);
          channel?.postMessage({ room: record.room, join_id: record.join_id });
          if (room === leaving) { room = null; leaving.stop(); emit('guest-changed'); }
        } catch (error) {
          if (!(error instanceof RoomChangedError)) throw error;
          forgotten(leaving.record.room, leaving.record.join_id);
        }
        // The browser has already forgotten the project, even if the relay is offline.
        break;
      }
      case 'chat_send': {
        if (args.steer) throw { kind: 'not_in_browser', message: "A steer can't go from the browser. Press Send to send it as a message." };
        const destination = commandRoom(args.id);
        if (!destination) throw new Error('Open a project first.');
        await destination.send(args.text, args.context, args.cook, args.channel);
        result = null;
        break;
      }
      case 'owner_agent_ask': {
        const destination = commandRoom(args.id);
        if (!destination) throw new Error('Open a project first.');
        await destination.send(args.text, undefined, undefined, args.channel, { member: String(args.member), name: String(args.agent) });
        result = null;
        break;
      }
      case 'guest_members': {
        if (args.act !== 'list') throw { kind: 'not_in_browser', message: 'Change who can join from Yoke for Mac.' };
        const destination = commandRoom(args.id);
        if (!destination) throw new Error('Open a project first.');
        result = await destination.listMembers();
        break;
      }
      case 'guest_channel_join': {
        const destination = commandRoom(args.id);
        if (!destination) throw new Error('Open a project first.');
        await destination.setJoined(args.channel, args.join === true);
        result = null;
        break;
      }
      case 'library_list': case 'library_content': {
        const asked = commandRoom(args.id);
        if (!asked) throw new Error('Open a project first.');
        result = cmd === 'library_list'
          ? listedItems(await asked.askLibrary({ op: 'list' }))
          : itemContent(await asked.askLibrary({ op: 'get', item: String(args.item) }));
        break;
      }
      case 'merge_queue': case 'merge_queue_jump': case 'merge_queue_undo': {
        const asked = commandRoom(args.id);
        if (!asked) throw new Error('Open a project first.');
        const ask = cmd === 'merge_queue' ? { op: 'queue' as const }
          : { op: cmd === 'merge_queue_jump' ? 'queue_jump' as const : 'queue_undo' as const, number: Number(args.pr) };
        result = mergeQueue(await asked.askLibrary(ask).catch(e => { throw queueRefusal(e); }));
        break;
      }
      case 'room_pictures': {
        const asked = commandRoom(args.id);
        if (!asked) throw new Error('Open a project first.');
        try { result = latestPictures(await asked.askLibrary({ op: 'pictures', have: args.have as Record<string, string> })); } catch (error) { throw picturesProblem(error); }
        break;
      }
      case 'check_in': case 'check_ins': {
        const told = commandRoom(args.id);
        if (!told) throw new Error('Open a project first.');
        const answer = await told.askLibrary({ op: cmd });
        result = cmd === 'check_ins' ? checkInAges(answer) : null;
        break;
      }
      case 'chat_history': result = thread(requested); break;
      case 'chat_image': result = picture(requested, String(args.reference)); break;
      case 'chat_poll': case 'chat_outbox': result = { events: thread(requested), errors: [], agent_requests: [], cursor: null, full: true }; break;
      case 'beads_list': result = need((requested?.beads as any)?.beads, 'task list'); break;
      case 'has_beads': result = need<unknown[]>((requested?.beads as any)?.beads, 'task list').length > 0; break;
      // A first look records the boundary; later alerts wait until the person is at this tab.
      case 'room_task_changes': result = matchesRoom(args.id) && room?.record.beads && (args.first || document.hasFocus()) ? [...((room.record.beads as any).changes ?? []), ...((room.record.beads as any).added ?? [])] : null; break;
      case 'kitchen_status': {
        const sent = need(requested?.agents, 'list of agents') as { closed?: boolean; owner_agents?: unknown };
        // Views read an empty list as every agent having left, so none running is said by its kind.
        result = sent.closed ? { kind: 'agents_closed', message: "This project's agents aren't running right now.", owner_agents: sent.owner_agents ?? [] } : sent;
        break;
      }
      case 'guest_dismiss': {
        const destination = commandRoom(args.id);
        if (destination) await destination.dismiss(args.msg);
        break;
      }
      case 'relay_up': {
        try { const response = await env.fetch(`${relay}/api/health`); result = response.ok && (await response.json()).protocol === 2; } catch { result = false; } break;
      }
      case 'stop_state': result = { stopped: false, running: [], kitchens: [], settled: true }; break;
      case 'agent_aliases': result = []; break;
      case 'log_ui': break;
      // The tab stays "Yoke": a browser keeps its tabs' titles in its history, past a sign-out.
      case 'set_title': break;
      case 'notify': if (typeof window !== 'undefined') showBanner(args as WebBanner, payload => emit('attention://open', payload)); break;
      default: throw { kind: 'not_in_browser', message: 'This is not available in the browser. Use Yoke for Mac.' };
    }
    return result as T;
  }
  return { invoke, drop, check, recoverPending, listen: async (name: string, fn: (e: { payload: unknown }) => void) => { const set = listeners.get(name) ?? new Set(); listeners.set(name, set); set.add(fn);
    if (name === 'guest-forgotten' && unheard) { fn({ payload: unheard }); unheard = null; }
    return () => { set.delete(fn); }; }, dispose: () => { drop(); channel?.close(); if (typeof window !== 'undefined') { window.removeEventListener('pageshow', lifecycle); document.removeEventListener('visibilitychange', lifecycle); } } };
}

type Bridge = ReturnType<typeof createGuestBridge>;
let active: Pick<Bridge, 'invoke' | 'listen'> | undefined;
/** Installed once by the web shell before importing the shared UI. */
export function installBridge(bridge: Pick<Bridge, 'invoke' | 'listen'>) { active = bridge; }
export async function invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!active) throw { kind: 'not_in_browser', message: 'The browser client has not started.' };
  return active.invoke<T>(cmd, args);
}
export async function listen<T = unknown>(event: string, callback: (event: { payload: T }) => void) {
  if (!active) throw { kind: 'not_in_browser', message: 'The browser client has not started.' };
  return active.listen(event, callback as (e: { payload: unknown }) => void);
}

/** The web window doesn't open native file pickers. */
export async function open(): Promise<never> {
  throw { kind: 'not_in_browser', message: 'Open files on the Mac app.' };
}
