// The channels an invited person can read, as guest.rs keeps them on a Mac: the host's app hands
// each person their own list and the keys of their private channels in a sealed `dm` frame, and a
// private channel's messages come as `channel` frames sealed with that channel's key.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { cleanTicketLink } from './helpTickets';
import { GENERAL, ONLY_GENERAL, type Channel, type ChannelsView } from '../channelsLogic';
import { encode, open, parseKey, seal, validId } from './seal';
import type { RoomRecord } from './store';

/** The same words the host's app refuses with (`CHANNEL_GONE` in room.rs). */
export const CHANNEL_GONE = 'That channel is gone. Choose another one.';
/** The private messages kept unopened for keys handed later, and their most characters in all. */
export const SEALED_KEPT = 50;
const SEALED_CHARS = 1 << 20;
const READS_EVERY = 6 * 60 * 60 * 1000;

export interface SharedChannels { channels: Channel[]; names: Record<string, string>; placed: Record<string, string>; threads?: Record<string, string>; /** Messages moved to another channel, whose place only `placed` says. */ moved?: string[] }

const isMap = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const isWords = (x: unknown): x is string[] => Array.isArray(x) && x.every(v => typeof v === 'string');
const isNames = (x: unknown): x is Record<string, string> => isMap(x) && Object.values(x).every(v => typeof v === 'string');
const isChannel = (x: unknown): x is Channel => isMap(x) && typeof x.id === 'string' && typeof x.name === 'string'
  && (x.agents == null || isWords(x.agents)) && (x.people == null || isWords(x.people)) && (x.joined == null || isWords(x.joined));
const isKeys = (x: unknown): x is Record<string, string[]> => isMap(x)
  && Object.entries(x).every(([id, keys]) => validId(id) && isWords(keys) && keys.length > 0 && keys.every(k => parseKey(k)));
const json = (plain: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(plain));

/** Take in what the host's app hands this person: the whole set each time, so it replaces the last
 *  one, and opens what came before its key. False for any other direct message, which is left. */
export function takeHandout(record: RoomRecord, host: string, body: string): boolean {
  let said: unknown;
  try { said = json(open(parseKey(record.key)!, 'host', 'dm', record.room, body).plain); } catch { return false; }
  if (!isMap(said) || said.kind !== 'channels' || said.from !== host || said.to !== record.member || !isKeys(said.keys)) return false;
  const { shared } = said;
  if (shared == null) delete record.shared;
  else {
    if (!isMap(shared) || !Array.isArray(shared.channels) || !shared.channels.every(isChannel)
      || !isNames(shared.names ?? {}) || !isNames(shared.placed ?? {}) || !isNames(shared.threads ?? {}) || !isWords(shared.moved ?? [])) return false;
    record.shared = { channels: shared.channels, names: (shared.names ?? {}) as Record<string, string>, placed: (shared.placed ?? {}) as Record<string, string>, ...(shared.threads ? { threads: shared.threads as Record<string, string> } : {}), ...(shared.moved ? { moved: shared.moved as string[] } : {}) };
  }
  record.channel_keys = said.keys;
  record.sealed = (record.sealed ?? []).filter(kept => !openPrivate(record, kept));
  return true;
}

/** Whether this person is in `channel`, as the host's app answered their own change, until it next
 *  hands them their channels. */
export function noteJoined(record: RoomRecord, channel: string, joined: boolean) {
  const c = record.shared?.channels.find(c => c.id === channel);
  if (c?.joined) c.joined = joined && record.member ? [record.member] : [];
}

/** A private channel's message. One no key opens is kept: its key can come after it. */
export function takePrivate(record: RoomRecord, body: string) {
  if (openPrivate(record, body)) return;
  const kept = [...(record.sealed ?? []), body];
  let size = kept.reduce((n, b) => n + b.length, 0);
  while (kept.length > SEALED_KEPT || size > SEALED_CHARS) size -= kept.shift()!.length;
  record.sealed = kept;
}

function openPrivate(record: RoomRecord, body: string): boolean {
  for (const [channel, keys] of Object.entries(record.channel_keys ?? {})) {
    // The newest first: the older ones open what was said before someone was removed.
    for (const key of [...keys].reverse()) {
      let opened;
      try { opened = open(parseKey(key)!, 'host', 'channel', record.room, body); } catch { continue; }
      try {
        const event = json(opened.plain);
        if (/^e\d+$/.test(opened.id) && isMap(event)) (record.events ??= {})[opened.id] ??= { ...event, channel };
      } catch { /* Opened but not a message: nothing to show or to keep. */ }
      return true;
    }
  }
  return false;
}

type Said = { type?: unknown; id?: unknown; target?: unknown; channel?: unknown };
/** The message an event belongs to; something posted unasked is its own, and a reaction is its
 *  message's, which `target` names (`message|id`, `posted|id` or `reply|id|file`). */
function messageOf(e: Said): string | undefined {
  const id = e.type === 'reaction' && typeof e.target === 'string' ? e.target.split('|')[1] : e.id;
  return typeof id === 'string' ? id : undefined;
}

/** The channel of each message outside General: as the event says, or the list for older ones. */
function placed(record: RoomRecord): Record<string, string> {
  const at = { ...record.shared?.placed };
  const moved = new Set(record.shared?.moved);
  for (const event of Object.values(record.events ?? {}) as Said[]) {
    const message = messageOf(event);
    if (message !== undefined && !moved.has(message) && typeof event.channel === 'string') at[message] = event.channel;
  }
  return at;
}

/** The channels as the window draws them; null until the host's app shares them, as an older one never does. */
export function channelsView(record: RoomRecord): (ChannelsView & { names: Record<string, string> }) | null {
  const { shared } = record;
  return shared ? { channels: [...ONLY_GENERAL.channels, ...shared.channels], placed: placed(record), names: shared.names, ...(shared.threads ? { threads: shared.threads } : {}) } : null;
}

/** The thread's events in order. What was said in a channel this person can't read any more is left
 *  out, rather than shown as said in General. */
export const readableEvents = (record: RoomRecord | undefined): Record<string, any>[] => numberedEvents(record).map(([, event]) => event);

/** `readableEvents`, each with the number the host's app gave it. */
export function numberedEvents(record: RoomRecord | undefined): [number, Record<string, any>][] {
  const at = record ? placed(record) : {};
  const readable = record?.shared && new Set(record.shared.channels.map(c => c.id));
  return Object.entries(record?.events ?? {})
    .map(([key, event]) => [Number(key.slice(1)), event as Said] as const)
    .sort(([a], [b]) => a - b)
    .filter(([, event]) => {
      const channel = at[messageOf(event) ?? ''];
      return !readable || !channel || readable.has(channel);
    })
    .map(([n, { channel: _channel, ...event }]) => { cleanTicketLink(event); return [n, event]; });
}

/** Why a message to `cook` can't go in `channel`, or undefined when it can. The host's app checks again. */
export function channelRefusal(record: RoomRecord, channel?: string, cook?: string): string | undefined {
  if (!channel || channel === GENERAL) return;
  const c = record.shared?.channels.find(c => c.id === channel);
  if (!c) return CHANNEL_GONE;
  if (!c.agents || (cook && cook !== 'sous' && c.agents.includes(cook))) return;
  return `Only ${c.agents.map(a => `@${a}`).join(', ')} can be asked in ${c.name}. Write to one of them, or send this in General.`;
}

/** What the host's app is told of a message in `channel`, when that is private by the last list it
 *  gave: `to_people` in room.rs, with the newest of its keys when it is being `written` now. */
export function toPeople(record: RoomRecord, channel?: string, written = false): string | undefined {
  if (!channel || !record.shared?.channels.find(c => c.id === channel)?.people) return undefined;
  const key = written ? record.channel_keys?.[channel]?.at(-1) : undefined;
  return 'channel_people' + (key ? `:${bytesToHex(sha256(new TextEncoder().encode(key))).slice(0, 16)}` : '');
}
/** As long as any of those. */
export const LONGEST_TO = `channel_people:${'0'.repeat(16)}`;

/** Whether it is time to tell the host's app again that this one reads private channels: the relay
 *  keeps the word a day, so one said to a host away longer is lost. A clock set back counts too. */
export const readsDue = (record: RoomRecord, now: number) =>
  record.reads_said === undefined || Math.abs(now - record.reads_said) >= READS_EVERY;

/** The frame that tells the host's app this one can read private channels. `browser`: the person's
 *  Mac speaks under the same member id, and this must not pass for its word. */
export function readsFrame(record: RoomRecord, host: string) {
  const id = `dc-${encode(crypto.getRandomValues(new Uint8Array(12)))}`;
  const said = new TextEncoder().encode(JSON.stringify({ kind: 'reads', from: record.member, to: host, browser: true }));
  return { v: 1, type: 'dm', to: host, body: seal(parseKey(record.key)!, 'guest', 'dm', record.room, id, said) };
}
