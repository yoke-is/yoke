// A browser guest's reads of the project's Library, over the room: the read half of
// src-tauri/src/library_room.rs. An ask is one sealed `presence` frame, which the relay passes
// only to the host. The answer is a JSON header line and then any bytes, base64'd and cut into
// parts, each sealed for this member.
import { MAX_BYTES } from '../libraryLogic';
import { open, seal, validId } from './seal';

const KIND = 'presence';
const PREFIX = 'lib-';
const PART_CHARS = 160_000;
const HEADER_MAX = 4 * 1024 * 1024;
const PARTS_MAX = Math.ceil((Math.ceil((MAX_BYTES + HEADER_MAX) / 3) * 4) / PART_CHARS);
/** How long to wait for the host's first heartbeat, which says how it answers; it beats every 5 s. */
const HEARTBEAT_WAIT = 12_000;
/** How long the host may be quiet before an ask is given up. Each part of the answer starts it again. */
const QUIET = 30_000;

export const LIBRARY_OFFLINE = "The host's Yoke has to be open and online to show its Library; try again.";
const NO_ANSWER = "The host's Yoke didn't answer. It has to be open, online and up to date; try again.";
const HOST_UPDATE = 'Ask the host to update Yoke: their Library needs a newer version before you can use it.';
const OTHER_REPLY = "The host's Yoke answered with something else; try again.";

export type LibraryAsk = { op: 'list' } | { op: 'get'; item: string } | { op: 'memory' };
export interface LibraryReply { header: Record<string, unknown>; bytes: Uint8Array }
interface Part { req: string; recipient?: string; part: number; parts: number; data: string }
interface Waiting { got: (string | undefined)[]; left: number; heard: () => void; finish: (result: string | Error) => void }

/** Whether a `presence` body is part of a Library answer, read without opening it. */
export const isLibrary = (body: string) => body.startsWith(PREFIX);

const sentence = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);

function isPart(v: unknown): v is Part {
  const p = v as Partial<Part> | null;
  return !!p && typeof p.req === 'string' && typeof p.data === 'string'
    && Number.isInteger(p.part) && Number.isInteger(p.parts)
    && p.parts! >= 1 && p.parts! <= PARTS_MAX && p.part! >= 0 && p.part! < p.parts!
    && p.data.length <= PART_CHARS && p.data.length % 4 === 0;
}

function readReply(data: string): LibraryReply {
  let header: unknown, bytes: Uint8Array;
  try {
    const all = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    const line = all.indexOf(10);
    if (line < 0) throw new Error();
    header = JSON.parse(new TextDecoder().decode(all.subarray(0, line)));
    bytes = all.subarray(line + 1);
  } catch { throw new Error(OTHER_REPLY); }
  if (!header || typeof header !== 'object') throw new Error(OTHER_REPLY);
  const { op, error } = header as { op?: unknown; error?: unknown };
  if (op === 'refused') throw new Error(typeof error === 'string' && error ? sentence(error) : OTHER_REPLY);
  return { header: header as Record<string, unknown>, bytes };
}

/** One room's Library asks, and whether its host can answer them. */
export class LibraryAsks {
  /** What the host's latest heartbeat said of private Library delivery; undefined before one. */
  private delivers?: boolean;
  private beats = new Set<(error?: Error) => void>();
  private asks = new Map<string, Waiting>();

  heartbeat(delivers: boolean) {
    this.delivers = delivers;
    for (const beat of [...this.beats]) beat();
  }

  /** Resolves once the host is known to answer a guest privately; rejects with why it doesn't. */
  async ready() {
    if (this.delivers === undefined) await new Promise<void>((resolve, reject) => {
      const done = (error?: Error) => { clearTimeout(timer); this.beats.delete(done); if (error) reject(error); else resolve(); };
      const timer = setTimeout(() => done(new Error(LIBRARY_OFFLINE)), HEARTBEAT_WAIT);
      this.beats.add(done);
    });
    if (!this.delivers) throw new Error(HOST_UPDATE);
  }

  async ask(key: Uint8Array, room: string, member: string, ask: LibraryAsk, send: (body: string) => void): Promise<LibraryReply> {
    const req = crypto.randomUUID().replace(/-/g, '');
    const line = new TextEncoder().encode(`${JSON.stringify(ask)}\n`);
    const part = { req, recipient: member, private_reply: true, part: 0, parts: 1, data: btoa(String.fromCharCode(...line)) };
    const body = seal(key, 'guest', KIND, room, `${PREFIX}${req}-0`, new TextEncoder().encode(JSON.stringify(part)));
    const data = await new Promise<string>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const finish = (result: string | Error) => {
        clearTimeout(timer);
        this.asks.delete(req);
        if (result instanceof Error) reject(result); else resolve(result);
      };
      const heard = () => { clearTimeout(timer); timer = setTimeout(() => finish(new Error(NO_ANSWER)), QUIET); };
      this.asks.set(req, { got: [], left: 0, heard, finish });
      heard();
      try { send(body); } catch { finish(new Error(LIBRARY_OFFLINE)); }
    });
    return readReply(data);
  }

  /** Takes one part of the host's answer. One that isn't for an ask waiting here is passed over. */
  take(key: Uint8Array, room: string, member: string, body: string) {
    const id = body.slice(0, body.indexOf('.'));
    const req = id.slice(PREFIX.length, id.lastIndexOf('-'));
    const waiting = this.asks.get(req);
    if (!waiting || !validId(id)) return;
    let part: unknown;
    try { part = JSON.parse(new TextDecoder().decode(open(key, 'host', KIND, room, body).plain)); } catch { return; }
    if (!isPart(part) || part.recipient !== member || id !== `${PREFIX}${part.req}-${part.part}`) return;
    if (waiting.got.length !== part.parts) { waiting.got = new Array(part.parts).fill(undefined); waiting.left = part.parts; }
    if (waiting.got[part.part] === undefined) waiting.left--;
    waiting.got[part.part] = part.data;
    if (waiting.left) waiting.heard(); else waiting.finish(waiting.got.join(''));
  }

  /** The connection ended: no answer can come for what was asked on it. */
  disconnected() {
    this.delivers = undefined;
    for (const ask of [...this.asks.values()]) ask.finish(new Error(LIBRARY_OFFLINE));
  }

  stop() {
    this.disconnected();
    for (const beat of [...this.beats]) beat(new Error(LIBRARY_OFFLINE));
  }
}

/** The items of a `list` answer, as the window lists them: a guest never opens a file. */
export function listedItems({ header }: LibraryReply) {
  if (header.op !== 'items' || !Array.isArray(header.items)) throw new Error(OTHER_REPLY);
  return header.items.map(item => ({ ...item, opens: false }));
}

/** The content of a `get` answer, as base64. */
export function itemContent({ header, bytes }: LibraryReply) {
  if (header.op !== 'content' || typeof header.mime !== 'string') throw new Error(OTHER_REPLY);
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { mime: header.mime, data: btoa(text) };
}

const MEMORY_HOST_UPDATE = "The host's Yoke needs an update before it can share the project's Memory.";
/** How a host from before Memory was shared with the asker's role starts its answer (`memory_refusal` in library_room.rs). */
const OLD_HOST = ["not a library ask", "only an owner the host let in can open the project's memory"];

/** What the host's Memory found that this person may read, as the app's Memory view takes it. */
export async function memoryFinds(ask: Promise<LibraryReply>) {
  let header: LibraryReply['header'];
  try { ({ header } = await ask); } catch (e) {
    const said = e instanceof Error ? e.message.toLowerCase() : '';
    throw OLD_HOST.some(old => said.startsWith(old)) ? new Error(MEMORY_HOST_UPDATE) : e;
  }
  if (header.op !== 'memory' || !Array.isArray(header.moments)) throw new Error(OTHER_REPLY);
  return { state: 'ready', moments: header.moments, feedback: [], missing: [], reading: false, notice: null };
}
