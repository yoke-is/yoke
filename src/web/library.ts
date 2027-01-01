// A browser guest's reads of the project's Library, and a Viewer's joins and leaves of channels,
// over the room: part of src-tauri/src/library_room.rs. An ask is one sealed `presence` frame, which the relay passes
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

export const LIBRARY_OFFLINE = "The owner's Yoke has to be open and online to show its Library; try again.";
const PICTURES_OFFLINE = "The owner's Yoke has to be open and online to share the agents' pictures.";
const PICTURES_UPDATE = "The owner's Yoke needs an update before it can share the agents' pictures.";
export const NO_ANSWER = "The owner's Yoke didn't answer. It has to be open, online and up to date; try again.";
export const HOST_UPDATE = 'Ask the owner to update Yoke: their Library needs a newer version before you can use it.';
/** How a host that predates an ask starts its answer (`NOT_AN_ASK` in library_room.rs). */
export const NOT_AN_ASK = /^not a library ask/i;
export const OTHER_REPLY = "The owner's Yoke answered with something else; try again.";

export type LibraryAsk = { op: 'list' } | { op: 'get'; item: string } | { op: 'channel'; channel: string; join: boolean }
  | { op: 'queue' } | { op: 'queue_jump' | 'queue_undo'; number: number }
  | { op: 'pictures'; have: Record<string, string> };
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

  async ask(key: Uint8Array, room: string, member: string, ask: LibraryAsk | CheckInAsk, send: (body: string) => void): Promise<LibraryReply> {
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

/** The project's merge queue, as src-tauri/src/merge_queue.rs shares it. */
export function mergeQueue({ header }: LibraryReply) {
  if (header.op !== 'queue' || !header.view || typeof header.view !== 'object') throw new Error(OTHER_REPLY);
  return header.view;
}

/** Why a merge queue ask failed: a Yoke from before it was shared can't read the ask. */
export const queueRefusal = (error: unknown) => error instanceof Error && NOT_AN_ASK.test(error.message)
  ? new Error("This project's Yoke needs an update before it can show the merge queue.") : error;

/** The content of a `get` answer, as base64. */
export function itemContent({ header, bytes }: LibraryReply) {
  if (header.op !== 'content' || typeof header.mime !== 'string') throw new Error(OTHER_REPLY);
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { mime: header.mime, data: btoa(text) };
}

const JPEG = /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/;

/** The agents' latest pictures from a `pictures` answer. Only a JPEG sent with it is shown, so the page loads nothing else. */
export function latestPictures({ header, bytes }: LibraryReply) {
  let all: unknown;
  try { all = header.op === 'pictures' && JSON.parse(new TextDecoder().decode(bytes)); } catch { /* refused below */ }
  if (!Array.isArray(all)) throw new Error(OTHER_REPLY);
  return all.filter(p => p && typeof p.agent === 'string' && typeof p.stamp === 'string' && Number.isFinite(p.at)
    && (p.new === null || (typeof p.new?.words === 'string' && typeof p.new.image === 'string' && JPEG.test(p.new.image))));
}

/** Why the agents' pictures can't be shown, where the Library's words for it would name the wrong thing. */
export function picturesProblem(error: unknown): Error {
  const said = error instanceof Error ? error.message : String(error);
  if (said === LIBRARY_OFFLINE) return new Error(PICTURES_OFFLINE);
  return NOT_AN_ASK.test(said) || said === HOST_UPDATE ? new Error(PICTURES_UPDATE) : new Error(said);
}

export type CheckInAsk = { op: 'check_in' } | { op: 'check_ins' };

/** The ages of a `check_ins` answer; src/checkInsLogic.ts reads them. */
export function checkInAges({ header }: LibraryReply) {
  if (header.op !== 'check_ins') throw new Error(OTHER_REPLY);
  return header.ages;
}
