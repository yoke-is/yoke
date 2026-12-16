import { BrowserStore } from './store';
import { GuestRoom, parseLink, type GuestEnv } from './guest';
import { newSecret } from './keywrap';
/** The transport boundary; the shell injects sign-in and confirmation UI. */
export function createGuestBridge(store: BrowserStore, env: GuestEnv, sub: () => string, relay: string, trusted: string[]) {
  let room: GuestRoom | null = null;
  const recoveries = new Map<string, GuestRoom>();
  const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
  const emit = (name: string, payload?: unknown) => listeners.get(name)?.forEach(fn => fn({ payload }));
  const roomEnv = (person: string): GuestEnv => ({ ...env, changed: () => { env.changed(); emit('guest-changed'); }, stale: () => { if (sub() === person) env.stale(); } });
  const thread = () => Object.entries(room?.record.events ?? {})
    .sort(([a], [b]) => Number(a.slice(1)) - Number(b.slice(1)))
    .map(([, value]) => {
      const event = value as { type?: string; to?: string; author?: { role?: string; name?: string } };
      const host = event.author?.role === 'host' ? room!.sharedHost() : null;
      const named = host ? { ...event, author: { ...event.author, name: host.name } } : event;
      return named.type === 'sent' ? { ...named, to: room!.record.room } : named;
    });
  const drop = () => { room?.stop(); room = null; for (const pending of recoveries.values()) pending.stop(); recoveries.clear(); emit('guest-changed'); };
  async function openStored(record: GuestRoom['record'], person: string, select = true) {
    if (room?.record.room === record.room && room.sub === person) return room;
    let opened = recoveries.get(record.room);
    const fresh = !opened;
    if (!opened) { opened = new GuestRoom(store, person, record, roomEnv(person)); recoveries.set(record.room, opened); }
    if (select) {
      if (room?.record.secret) recoveries.set(room.record.room, room); else room?.stop();
      room = opened; recoveries.delete(record.room);
    }
    if (fresh) await opened.connect();
    return opened;
  }
  async function recoverPending() {
    const person = sub();
    for (const record of await store.rooms(person)) if (record.secret) await openStored(record, person, !room);
  }
  async function notifyLeave(leaving: GuestRoom) {
    const { relay, room, member, admitted } = leaving.record;
    if (!member || admitted || sub() !== leaving.sub) return;
    const token = await env.token();
    if (!await store.valid(leaving.sub) || sub() !== leaving.sub) return;
    await env.fetch(`${relay}/api/rooms/${room}/leave`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, keepalive: true });
  }
  async function check() { if (!await store.valid(sub())) { drop(); env.stale(); } }
  const lifecycle = () => void check();
  if (typeof window !== 'undefined') { window.addEventListener('pageshow', lifecycle); document.addEventListener('visibilitychange', lifecycle); }
  async function invoke<T = unknown>(cmd: string, args: Record<string, any> = {}): Promise<T> {
    let result: unknown;
    if (room && room.sub !== sub()) drop();
    if (room && !await store.valid(sub())) { drop(); env.stale(); }
    const records = await store.rooms(sub());
    switch (cmd) {
      case 'app_mode': result = { mode: 'guest', room: room?.view() ?? null }; break;
      case 'guest_join': {
        const link = parseLink(args.link, relay, trusted);
        const record = { ...link, ...(link.key_token ? { key_ask: newSecret() } : {}), name: String(args.name ?? '') };
        const person = sub();
        const saved = await store.stageJoin(person, record);
        if (saved?.member || saved?.secret) {
          // A pending POST may have landed: hello recovers it before any retry of the invite.
          result = (await openStored(saved, person)).view(); break;
        }
        const joined = new GuestRoom(store, person, record, roomEnv(person));
        // Redeem without touching an existing room or its live connection on refusal.
        await joined.redeem(false);
        drop(); joined.record = await store.commitJoin(person, joined.record); room = joined;
        await env.persist(); await room.connect(); result = room.view(); break;
      }
      case 'guest_open': {
        const record = records.find(r => r.room === args.room);
        if (!record) throw new Error('This browser no longer has the key to this project. Ask the host for a new link.');
        result = (await openStored(record, sub())).view(); break;
      }
      case 'guest_view': result = room?.view() ?? null; break;
      case 'list_projects': result = records.filter(r => r.member && !r.secret).map(r => ({ id: r.room, name: 'Shared project', folder: '', kitchen: { host: "the host's Mac", name: 'kitchen' }, chief: (r.agents as any)?.chief ?? '', subtitle: '', remote_agent: null, improving: false })); break;
      case 'guest_leave': {
        if (!room) break;
        const leaving = room;
        drop();
        await store.write(leaving.sub, leaving.record.room);
        // The browser has already forgotten the project, even if the relay is offline.
        void notifyLeave(leaving).catch(() => {});
        break;
      }
      case 'chat_send': if (args.steer) throw { kind: 'not_in_browser', message: 'Owner steering is not available yet.' }; if (!room) throw new Error('Open a project first.'); await room.send(args.text, args.context, args.cook); result = null; break;
      case 'chat_history': result = thread(); break;
      case 'chat_poll': case 'chat_outbox': result = { events: thread(), errors: [], agent_requests: [], cursor: null, full: true }; break;
      case 'beads_list': result = (room?.record.beads as any)?.beads ?? []; break;
      case 'has_beads': result = !!(room?.record.beads as any)?.beads?.length; break;
      // A browser shows no banners, so what changed waits until the person is at this tab. A first look shows nothing.
      case 'room_task_changes': result = room?.record.beads && (args.first || document.hasFocus()) ? (room.record.beads as any).changes ?? [] : null; break;
      case 'kitchen_status': result = room?.record.agents ?? { agents: [] }; break;
      case 'guest_dismiss': if (room) { room.record.outbox = room.record.outbox?.filter(p => p.id !== args.msg || !['refused', 'failed'].includes(p.ack?.status ?? '')); await room.save(); emit('guest-changed'); } break;
      case 'relay_up': {
        try { const response = await env.fetch(`${relay}/api/health`); result = response.ok && (await response.json()).protocol === 2; } catch { result = false; } break;
      }
      case 'stop_state': result = { stopped: false, running: [], kitchens: [], settled: true }; break;
      case 'agent_aliases': result = []; break;
      case 'log_ui': case 'notify': case 'set_badge': break;
      default: throw { kind: 'not_in_browser', message: 'This is not available in the browser. Use Yoke for Mac.' };
    }
    return result as T;
  }
  return { invoke, drop, check, recoverPending, listen: async (name: string, fn: (e: { payload: unknown }) => void) => { const set = listeners.get(name) ?? new Set(); listeners.set(name, set); set.add(fn); return () => { set.delete(fn); }; }, dispose: () => { drop(); if (typeof window !== 'undefined') { window.removeEventListener('pageshow', lifecycle); document.removeEventListener('visibilitychange', lifecycle); } } };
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
