// A bead's canvases shared live in a room. Each canvas is a Yjs document (Yjs,
// MIT; see LICENSES/MIT-yjs.txt): a map of Excalidraw elements by id and a map
// of pasted files by id. Peers swap state vectors (sync1), the updates the
// other lacks (sync2), and each edit (update), split into parts small enough
// for one relay frame. Only the host seeds a document from its file and writes
// it back; a guest holds it in memory. A document is named `bead/canvas`; a
// guest asks which canvases a bead has with `list`, which names the bead alone.
import * as Y from "yjs";
import { SaveQueue } from "./canvasLogic";
import { pieces } from "./updatePieces";
import { fromBase64, toBase64 } from "../base64";
import { isUnreachable, refusalWords, refusedWhilePreparing, toUiError } from "../logic";
import { MAX_BYTES, PART_CHARS } from "./wire";

export { MAX_BYTES, PART_CHARS } from "./wire";

/** The fields of an Excalidraw element this code reads; the rest travels as is. */
export interface El {
  id: string;
  version: number;
  versionNonce: number;
  isDeleted?: boolean;
  [k: string]: unknown;
}
export interface FileData {
  id: string;
  [k: string]: unknown;
}
export type Files = Record<string, FileData>;

export type Op = "sync1" | "sync2" | "update" | "list";
/** One part of a message, as the Rust side carries it. */
export interface Part {
  /** `bead/canvas`, or for `list` the bead. */
  doc: string;
  op: Op;
  id: string;
  part: number;
  parts: number;
  data: string;
}
/** A part the host took in: `from` names the guest. */
export interface Incoming extends Part {
  from: string;
  /** The sender's role in the room: what a Collaborator deletes is put back. */
  role?: "owner" | "lead" | "collaborator" | "viewer";
}

/** The most one change or catch-up carries, in messages of at most MAX_BYTES:
 *  about 70 relay frames, a seventh of the backlog the relay keeps for canvases. */
export const SHARED_MAX = 8 * 1024 * 1024;
/** Edits within this long go out as one update, so a drag isn't a frame per pointer move. */
export const BATCH_MS = 250;
/** Messages being put back together at once; past this the oldest is dropped (the next sync fills the gap). */
const ASSEMBLING_MAX = 64;
export const TOO_BIG = "An image over 1 MB isn't shared live, so others in the project don't see it. A smaller image will go.";
/** The same to a guest, whose window is all that holds it. */
export const TOO_BIG_GUEST = `${TOO_BIG} The one you added will be gone when you reopen Yoke.`;
/** A change past SHARED_MAX. */
export const CHANGE_TOO_BIG = "This change is over 8 MB, so others in the project didn't get it. Paste fewer images at once.";
/** A whole canvas past SHARED_MAX can't be sent to someone catching up. */
export const CANVAS_TOO_BIG = "This canvas is over 8 MB, so it can't be shared live. Large pasted images are usually why.";

/** Whether a canvas that couldn't be read for `e` may open in a moment: its Mac doesn't answer yet, or
 *  its project's agents are still being checked. */
export const mayOpenSoon = (e: unknown) => refusedWhilePreparing(e) || isUnreachable(toUiError(e));

/** A canvas that isn't on its task: reading it again soon changes nothing. */
export class NotOnTask extends Error {}

/** An element as Excalidraw needs it to place and draw it, stored under its own id.
 *  Another peer's document may hold anything. */
export function isElement(e: unknown, key?: string): e is El {
  if (!e || typeof e !== "object") return false;
  const x = e as Record<string, unknown>;
  return (
    typeof x.id === "string" &&
    (key === undefined || x.id === key) &&
    typeof x.type === "string" &&
    ["version", "versionNonce", "x", "y", "width", "height"].every((k) => Number.isFinite(x[k]))
  );
}

/** Excalidraw's rule: the higher version wins; on a tie, the lower nonce. */
export function wins(a: El, b: El): boolean {
  return a.version > b.version || (a.version === b.version && a.versionNonce < b.versionNonce);
}

/** What a view shows once `remote` arrives: each remote element unless the
 *  view's own beats it, in which case the view's goes back to the document. */
export function merge(view: readonly El[], remote: readonly El[]): { elements: El[]; writeBack: El[] } {
  const byId = new Map(view.map((e) => [e.id, e]));
  const writeBack: El[] = [];
  for (const r of remote) {
    const v = byId.get(r.id);
    if (v && wins(v, r)) writeBack.push(v);
    else byId.set(r.id, r);
  }
  return { elements: [...byId.values()], writeBack };
}

/** Canvas and sender pairs a bad part was already logged for, so a stream of them logs once. */
const warned = new Set<string>();

const LOCAL = "local";
/** This window's edits that waited, now written. */
const HELD = "held";
const REMOTE = "remote";
const SEED = "seed";
/** The file changed outside Yoke and was taken in: it is the file, so nothing is written back. */
const RELOAD = "reload";

/** Fields Excalidraw changes on every edit: two elements that differ only in these are the same drawing. */
const STAMPS = new Set(["version", "versionNonce", "updated"]);

/** Whether two elements draw the same, whatever their versions. */
function sameDrawing(a: El, b: El): boolean {
  const key = (e: El) => JSON.stringify(Object.keys(e).filter((k) => !STAMPS.has(k)).sort().map((k) => [k, e[k]]));
  return key(a) === key(b);
}

function nonce(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fffffff;
}

/** The SHA-256 of `text`'s UTF-8 bytes, in lowercase hex, as `canvas_stamp` gives a file's. */
export async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Whether every delete in `update` names a struct `doc` or the update itself already holds. */
export function deletesKnown(doc: Y.Doc, update: Uint8Array): boolean {
  const { structs, ds } = Y.decodeUpdate(update);
  const have = Y.decodeStateVector(Y.encodeStateVector(doc));
  // Only structs that continue what is held count: past a gap they would wait in Yjs too.
  const sorted = structs.filter((s) => !(s instanceof Y.Skip)).sort((x, y) => x.id.client - y.id.client || x.id.clock - y.id.clock);
  for (const s of sorted) {
    const at = have.get(s.id.client) ?? 0;
    if (s.id.clock <= at) have.set(s.id.client, Math.max(at, s.id.clock + s.length));
  }
  for (const [client, items] of ds.clients) for (const d of items) if (d.clock + d.len > (have.get(client) ?? 0)) return false;
  return true;
}

/** The elements `update` carries. */
function elementsIn(update: Uint8Array): El[] {
  return Y.decodeUpdate(update).structs.flatMap((s) => (s instanceof Y.Item && s.content instanceof Y.ContentAny ? s.content.arr.filter((v) => isElement(v)) : []));
}

/** Whether a pasted file goes in one room message, with room for what Yjs writes around it. */
function fits(id: string, file: FileData): boolean {
  const alone = new Y.Doc();
  alone.getMap("files").set(id, file);
  return Y.encodeStateAsUpdate(alone).length <= MAX_BYTES - 100;
}

/** One canvas's document. */
export class SharedCanvas {
  readonly doc = new Y.Doc();
  readonly elements = this.doc.getMap<El>("elements");
  readonly files = this.doc.getMap<FileData>("files");
  /** The file's own settings (background), kept when the host writes it back. */
  appState: Record<string, unknown> = {};
  /** Files too big for the room, which only this window and the file it saves hold: in the document,
   *  every later edit would wait at the others for them. */
  private readonly unshared = new Map<string, FileData>();

  constructor(private readonly tooBig: () => void = () => {}) {}

  private addFiles(files: Files, say = true) {
    const added = Object.entries(files).filter(([id]) => !this.files.has(id) && !this.unshared.has(id));
    const big = added.filter(([id, f]) => !fits(id, f));
    for (const [id, f] of big) this.unshared.set(id, f);
    for (const [id, f] of added) if (!this.unshared.has(id)) this.files.set(id, f);
    if (big.length && say) this.tooBig();
  }

  /** Whether an image drawn here is one the others don't get. */
  withholds(): boolean {
    return [...this.elements.values()].some((e) => !e?.isDeleted && this.unshared.has(e?.fileId as string));
  }

  /** Set by the room, which then calls `write` within BATCH_MS. */
  later?: () => void;
  /** Elements this window's editor changed since the last `write`. */
  private readonly waiting = new Map<string, El>();

  /** This window's edit: an element goes in only if it beats what the document holds. In a room it
   *  waits for `write`, since the document keeps a record of every state written to it. */
  edit(elements: readonly El[], files: Files, origin: string = LOCAL) {
    if (this.later && origin === LOCAL) {
      for (const e of elements) {
        const held = this.elements.get(e.id);
        if (!held || wins(e, held)) this.waiting.set(e.id, e);
      }
      if (this.waiting.size) this.later();
      elements = [];
    }
    this.doc.transact(() => {
      for (const e of elements) {
        const cur = this.elements.get(e.id);
        // A copy: the editor goes on changing its own, and would never beat itself.
        if (!cur || wins(e, cur)) this.elements.set(e.id, structuredClone(e));
      }
      this.addFiles(files, origin !== SEED);
    }, origin);
  }

  /** Take in the latest state of what waits; what someone else has since beaten is left out. */
  write() {
    const held = [...this.waiting.values()];
    this.waiting.clear();
    if (held.length) this.edit(held, {}, HELD);
  }

  /** The host's first read of the file. */
  seed(text: string | null) {
    if (!text) return;
    const s = JSON.parse(text) as { elements?: El[]; files?: Files; appState?: Record<string, unknown> };
    this.appState = s.appState ?? {};
    this.edit(s.elements ?? [], s.files ?? {}, SEED);
  }

  /** The file as edited outside Yoke: it wins. What differs from the document goes in
   *  with a version above every peer's, and what it no longer has is deleted, so every
   *  editor takes the change instead of putting its own back. Throws on a file it can't read. */
  reload(text: string) {
    const s = JSON.parse(text) as { elements?: unknown[]; files?: Files; appState?: Record<string, unknown> };
    const elements = (s.elements ?? []).filter((e): e is El => isElement(e));
    const inFile = new Set(elements.map((e) => e.id));
    this.doc.transact(() => {
      for (const e of elements) {
        const cur = this.elements.get(e.id);
        if (isElement(cur, e.id) && sameDrawing(cur, e)) continue;
        const version = Math.max(isElement(cur, e.id) ? cur.version : 0, e.version) + 1;
        this.elements.set(e.id, { ...e, version, versionNonce: nonce() });
      }
      for (const [id, cur] of [...this.elements.entries()]) {
        if (!inFile.has(id) && isElement(cur, id) && !cur.isDeleted) this.elements.set(id, { ...cur, isDeleted: true, version: cur.version + 1, versionNonce: nonce() });
      }
      this.addFiles(s.files ?? {});
    }, RELOAD);
    this.appState = s.appState ?? {};
  }

  /** What the document holds that an editor can draw: anything malformed is left out. */
  scene(): { elements: El[]; files: Files } {
    this.write();
    const elements = [...this.elements.entries()].filter(([k, e]) => isElement(e, k)).map(([, e]) => e);
    const files = Object.fromEntries([...this.unshared, ...this.files.entries()].filter(([k, f]) => !!f && typeof f === "object" && f.id === k));
    return { elements, files };
  }

  /** The scene as an Excalidraw file, as the host writes it. */
  text(): string {
    const { elements, files } = this.scene();
    return JSON.stringify({ type: "excalidraw", version: 2, source: "yoke", elements, appState: this.appState, files });
  }

  /** How far this window's own edits go, for `has` to look for in a peer's copy. */
  drew(): string {
    return `${this.doc.clientID}:${Y.getState(this.doc.store, this.doc.clientID)}`;
  }

  /** What this copy holds that `since` lacks, for a peer who asked. Left out is what still waits here for
   *  an edit that never came: a Collaborator's answer with a delete among that is refused whole. */
  answer(since: Uint8Array): Uint8Array {
    const { store } = this.doc;
    const { pendingDs, pendingStructs } = store;
    [store.pendingDs, store.pendingStructs] = [null, null];
    try {
      return Y.encodeStateAsUpdate(this.doc, since);
    } finally {
      [store.pendingDs, store.pendingStructs] = [pendingDs, pendingStructs];
    }
  }

  /** Whether this copy holds every edit `drew` told of; one that can't be read tells of none. */
  has(drew: string): boolean {
    const [, client, clock] = /^(\d{1,16}):(\d{1,16})$/.exec(drew) ?? [];
    return !client || Y.getState(this.doc.store, Number(client)) >= Number(clock);
  }

  /** A peer's update. Of two edits to one element made apart, Yjs keeps either, so the one that `wins`
   *  is put back, as an editor showing the canvas would. So is a shape or file whose entry is gone: Yoke
   *  marks a shape deleted and keeps its entry, but a peer still waiting for an edit can hold only the
   *  delete of the entry before it. `keeping` leaves the shapes not marked deleted to `applyKeeping`. */
  apply(update: Uint8Array, origin: string, keeping = false) {
    const held = [...this.elements.entries()].filter(([k, e]) => isElement(e, k)).map(([, e]) => e);
    const files = new Map(this.files.entries());
    this.doc.transact(() => {
      Y.applyUpdate(this.doc, update, origin);
      for (const e of held) if (!this.elements.has(e.id) && (!keeping || e.isDeleted)) this.elements.set(e.id, e);
      for (const [id, f] of files) if (!this.files.has(id)) this.files.set(id, f);
      for (const e of [...held, ...elementsIn(update)]) {
        const now = this.elements.get(e.id);
        if (isElement(now, e.id) && wins(e, now)) this.elements.set(e.id, e);
      }
    }, origin);
  }

  /** A peer's update that may add and change but not delete: in the same transaction, whatever
   *  it deleted comes back with a version above the delete, so every peer takes it back too. Not an
   *  image whose data never came: who pasted it too big must be able to take it away. */
  applyKeeping(update: Uint8Array, origin: string) {
    // A delete of something this document doesn't hold yet would wait in Yjs and land
    // with a later peer's update, past this check: refuse the whole update.
    if (!deletesKnown(this.doc, update)) throw new Error("a change deleting what the owner doesn't have was refused");
    const live = new Map([...this.elements.entries()].filter(([k, e]) => isElement(e, k) && !e.isDeleted));
    const came = new Set<unknown>([...this.files.keys(), ...this.unshared.keys()]);
    this.doc.transact(() => {
      this.apply(update, origin, true);
      for (const [id, was] of live) {
        const now = this.elements.get(id);
        if (isElement(now, id) && (!now.isDeleted || (was.type === "image" && !came.has(was.fileId)))) continue;
        const base = isElement(now, id) ? now : was;
        this.elements.set(id, { ...base, isDeleted: false, version: Math.max(base.version, was.version) + 1, versionNonce: nonce() });
      }
    }, origin);
  }

  empty(): boolean {
    return ![...this.elements.entries()].some(([k, e]) => isElement(e, k) && !e.isDeleted);
  }

  /** `f` gets the elements and files another peer changed. */
  onRemote(f: (elements: El[], files: Files) => void): () => void {
    const seen = (tx: Y.Transaction) => {
      if (tx.origin !== REMOTE) return;
      const els: El[] = [];
      const files: Files = {};
      for (const [changed, keys] of tx.changed) {
        const type: unknown = changed;
        for (const key of keys) {
          if (key === null) continue;
          if (type === this.elements) {
            const e = this.elements.get(key);
            // A copy: the editor changes what it's given (its z-order index), and the document's own must only change in a transaction.
            if (isElement(e, key)) els.push(structuredClone(e));
          } else if (type === this.files) {
            const file = this.files.get(key);
            if (file && typeof file === "object" && file.id === key) files[key] = structuredClone(file);
          }
        }
      }
      if (els.length || Object.keys(files).length) f(els, files);
    };
    this.doc.on("afterTransaction", seen);
    return () => this.doc.off("afterTransaction", seen);
  }
}

function messageId(): string {
  const abc = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => abc[x % abc.length]).join("");
}

/** The id of piece `n` of `of` of the answer to the `sync1` with id `ask`, so whoever asked can tell
 *  which request it answers and when it is whole. `window` tells apart the windows of one person, who
 *  all answer under one member id. An id takes 40 characters at most, so a longer `ask` than any Yoke
 *  makes isn't named. */
const answerId = (ask: string, window: string, n: number, of: number) => (/^[a-zA-Z0-9]{1,16}$/.test(ask) ? `re-${ask}-${window}-${n}-${of}` : undefined);
const ANSWER = /^re-([a-zA-Z0-9]+)-([a-zA-Z0-9]+)-(\d+)-(\d+)$/;

/** A message as the parts that carry it, or null when it is over MAX_BYTES. */
export function split(doc: string, op: Op, data: Uint8Array, id = messageId()): Part[] | null {
  if (data.length > MAX_BYTES) return null;
  const b64 = toBase64(data);
  const parts = Math.max(1, Math.ceil(b64.length / PART_CHARS));
  return Array.from({ length: parts }, (_, part) => ({ doc, op, id, part, parts, data: b64.slice(part * PART_CHARS, (part + 1) * PART_CHARS) }));
}

/** Puts parts back into messages; parts of one message arrive in order from one sender. */
export class Assembler {
  private open = new Map<string, string[]>();

  /** The whole message once its last part is in. */
  add(p: Part, from = ""): { doc: string; op: Op; id: string; data: Uint8Array } | null {
    if (p.parts === 1) return { doc: p.doc, op: p.op, id: p.id, data: fromBase64(p.data) };
    const key = `${from}/${p.id}`;
    // A first part starts the message over, even one seen before (a replay after a reconnect).
    const got = p.part === 0 ? [] : (this.open.get(key) ?? []);
    if (got.length !== p.part) {
      // A part went missing (a dropped connection): the next sync fills the gap.
      this.open.delete(key);
      return null;
    }
    got.push(p.data);
    if (got.length < p.parts) {
      this.open.delete(key);
      this.open.set(key, got);
      if (this.open.size > ASSEMBLING_MAX) this.open.delete(this.open.keys().next().value!);
      return null;
    }
    this.open.delete(key);
    return { doc: p.doc, op: p.op, id: p.id, data: fromBase64(got.join("")) };
  }
}

export interface RoomWire {
  send(parts: Part[]): Promise<void>;
}

interface Entry {
  canvas: SharedCanvas;
  ready: Promise<SharedCanvas>;
  pending: Uint8Array[];
  timer?: ReturnType<typeof setTimeout>;
  /** The last batch handed to the room, until the room took it. */
  sending?: Promise<void>;
  /** Open in a canvas tab on this Mac, which saves it itself. */
  shown: number;
  saver?: SaveQueue;
  /** Host: the SHA-256 of the file as the room last read or wrote it; null for no file,
   *  undefined when a tab may have written it since. */
  known?: string | null;
  /** Host: room saves of it under way, and how many have finished. */
  writing: number;
  saved: number;
}

/** How often the host checks the files of shared canvases no tab shows for edits made outside Yoke. */
export const CHECK_MS = 5000;
/** The longest wait between tries to open a canvas a guest's message was dropped for. */
export const REOPEN_MAX_MS = 60_000;
/** Canvases tried again at once; past this the oldest waits for its guest's next message. */
const REOPENING_MAX = 64;
/** How long guests have to send back what the host lacks once a canvas opens. */
export const SYNCING_MS = 10_000;
export const FILE_UNREADABLE = (bead: string) => `The canvas file of ${bead} was changed outside Yoke and can't be read, so the shared project keeps its own copy.`;

/** How long a guest waits for the host to say which canvases a bead has. */
export const LIST_MS = 8000;

/** Every canvas of one room, on the host's Mac or a guest's. */
export class CanvasRoom {
  private docs = new Map<string, Entry>();
  private assembler = new Assembler();
  /** Guest: who waits for the host's list of each bead's canvases. */
  private asking = new Map<string, ((ids: string[]) => void)[]>();
  constructor(
    private readonly wire: RoomWire,
    private readonly role: "host" | "guest",
    /** Host only: the canvas's file (`doc` is `bead/canvas`), or null. Throws NotOnTask for one not added to its bead. */
    private readonly load: (doc: string) => Promise<string | null> = async () => null,
    /** Host only: write the file of a canvas no tab has open. */
    private readonly save: (doc: string, text: string, empty: boolean) => Promise<void> = async () => {},
    private readonly problem: (message: string) => void = () => {},
    /** Guest: whether the host is online now. */
    private hostOnline = true,
    /** Host only: the canvases added to a bead. */
    private readonly list: (bead: string) => Promise<string[]> = async () => [],
    /** Host only: the SHA-256 of a canvas's file now, or null with none. Given, the room checks every CHECK_MS,
     *  and tries again to open the canvases in `dropped`. */
    private readonly stamp?: (doc: string) => Promise<string | null>,
    /** How a scene's text is hashed to compare with `stamp`. */
    private readonly hash: (text: string) => Promise<string> = sha256,
  ) {
    if (role === "host" && stamp) this.checker = setInterval(() => (void this.check(), void this.reopen()), CHECK_MS);
  }
  private checker?: ReturnType<typeof setInterval>;
  private checking = false;
  private reopening = false;

  /** Host: the room closed; stop checking files. */
  close() {
    clearInterval(this.checker);
    this.checker = undefined;
  }

  /** Guest: the canvases added to `bead`, as the host says; null when it doesn't answer in time. */
  canvases(bead: string, ms = LIST_MS): Promise<string[] | null> {
    return new Promise((resolve) => {
      const done = (ids: string[] | null) => {
        clearTimeout(timer);
        const left = (this.asking.get(bead) ?? []).filter((f) => f !== done);
        if (left.length) this.asking.set(bead, left);
        else this.asking.delete(bead);
        resolve(ids);
      };
      const timer = setTimeout(() => done(null), ms);
      this.asking.set(bead, [...(this.asking.get(bead) ?? []), done]);
      this.post(bead, "list", new Uint8Array());
    });
  }

  /** The canvas `doc` (`bead/canvas`); the host reads its file first, a guest asks the host for it. */
  open(doc: string): Promise<SharedCanvas> {
    const known = this.docs.get(doc);
    if (known) return known.ready;
    const canvas = new SharedCanvas(() => this.problem(this.role === "guest" ? TOO_BIG_GUEST : TOO_BIG));
    const entry: Entry = { canvas, ready: Promise.resolve(canvas), pending: [], shown: 0, writing: 0, saved: 0 };
    this.docs.set(doc, entry);
    if (this.role === "host") {
      entry.ready = this.load(doc).then(async (text) => {
        canvas.seed(text);
        entry.known = text === null ? null : await this.hash(text);
        // Guests' requests for it went unanswered: all it holds answers every one of them.
        if (this.dropped.delete(doc)) this.post(doc, "sync2", Y.encodeStateAsUpdate(canvas.doc), CANVAS_TOO_BIG, TOO_BIG);
        if (this.lost.has(doc) || this.unsynced.has(doc)) {
          this.sync(doc, canvas);
          setTimeout(() => {
            this.lost.delete(doc);
            // Someone never answered: what they drew may be missing.
            if (!this.unsynced.delete(doc)) return;
            this.lost.add(doc);
            setTimeout(() => this.lost.delete(doc), SYNCING_MS);
          }, SYNCING_MS);
        }
        return canvas;
      });
      entry.ready.catch(() => this.docs.delete(doc));
    } else this.sync(doc, canvas);
    canvas.doc.on("update", (u: Uint8Array, origin: unknown) => this.changed(doc, entry, u, origin));
    canvas.later = () => void (entry.timer ??= setTimeout(() => this.flush(doc, entry), BATCH_MS));
    return entry.ready;
  }

  /** A tab shows this canvas and saves it; while it does, the room doesn't. */
  show(doc: string, on: boolean) {
    const e = this.docs.get(doc);
    if (!e) return;
    // Before the room takes over saving: the tab has saved what waits.
    e.canvas.write();
    e.shown = Math.max(0, e.shown + (on ? 1 : -1));
    // The tab saved it its own way: the next check takes the file as it finds it.
    if (!e.shown) e.known = undefined;
  }

  /** Host: take in each file edited outside Yoke whose canvas no tab shows. One whose
   *  edit the room hasn't written yet waits: its own write would look like an outside edit. */
  private async check() {
    if (this.checking) return;
    this.checking = true;
    const idle = (e: Entry) => !e.shown && !e.writing && !e.saver?.unsaved && this.checker !== undefined;
    try {
      for (const [doc, e] of [...this.docs]) {
        if (!idle(e) || !(await e.ready.then(() => true, () => false))) continue;
        // A save that starts and ends while this reads would make what it read stale.
        const saved = e.saved;
        const still = () => idle(e) && e.saved === saved;
        // Unreachable (a stop, a Mac asleep): next time.
        const now = await this.stamp!(doc).catch(() => undefined);
        if (now === undefined || !still()) continue;
        if (e.known === undefined || now === null || now === e.known) {
          e.known = now;
          continue;
        }
        const text = await this.load(doc).catch(() => undefined);
        if (text === undefined || !still()) continue;
        // The stamp, not a hash of the text read, which the bridge may have decoded differently from the bytes.
        e.known = now;
        if (text === null) continue;
        try {
          e.canvas.reload(text);
        } catch {
          this.problem(FILE_UNREADABLE(doc.split("/")[0]));
        }
      }
    } finally {
      this.checking = false;
    }
  }

  /** Host: open the canvases in `dropped` that are due, one at a time. One that opens answers its guests. */
  private async reopen() {
    if (this.reopening) return;
    this.reopening = true;
    try {
      for (const [doc, d] of [...this.dropped]) {
        if (this.checker === undefined) return;
        if (Date.now() < d.at || !this.dropped.has(doc)) continue;
        // Stop refuses the stamp but not the reads `open` makes, so with everything stopped nothing is read.
        const e: unknown = await this.stamp!(doc).then(() => this.open(doc)).then(() => null, (x: unknown) => x);
        if (e instanceof NotOnTask) {
          this.dropped.delete(doc);
          this.lost.delete(doc);
          this.unsynced.delete(doc);
        } else if (e) {
          d.wait = Math.min(d.wait * 2, REOPEN_MAX_MS);
          d.at = Date.now() + d.wait;
        }
      }
    } finally {
      this.reopening = false;
    }
  }

  /** Guest: whether the host is online. Edits made while it was away go with the sync when it's back. */
  setHostOnline(on: boolean) {
    if (on === this.hostOnline) return;
    this.hostOnline = on;
    if (on) this.resync();
  }

  /** Guest: sync every canvas with the host, as after a reconnect; what was waiting to go goes with it. */
  resync() {
    for (const [doc, e] of this.docs) {
      e.pending = [];
      this.sync(doc, e.canvas);
    }
  }

  /** Host: canvases a guest's edit was lost from, as they couldn't be opened for it. Once one opens,
   *  guests are asked for what the host lacks, and it leaves these after SYNCING_MS. */
  readonly lost = new Set<string>();
  /** Host: who asked for a canvas that couldn't be opened, and may have drawn while the host was away,
   *  until they send what the host lacks. */
  readonly unsynced = new Map<string, Set<string>>();

  /** Host: canvases a guest's message was dropped for, as they couldn't be opened: when to try each
   *  again, and how long it waits after that try fails. */
  private readonly dropped = new Map<string, { at: number; wait: number }>();

  /** Parts from the relay, in the order they came. One that can't be read is
   *  dropped on its own: the next sync brings its canvas back in step. */
  async receive(parts: (Part | Incoming)[]) {
    for (const p of parts) {
      try {
        const m = this.assembler.add(p, "from" in p ? p.from : "");
        if (!m) continue;
        if (m.op === "list") {
          await this.listed(m.doc, m.data);
          continue;
        }
        const canvas = await this.open(m.doc).catch(() => null);
        if (!canvas) {
          // Only a Viewer's request counts: what a Viewer draws is never taken.
          if (!("from" in p) || (p.role === "viewer" && m.op !== "sync1")) continue;
          if (!this.dropped.has(m.doc)) this.dropped.set(m.doc, { at: Date.now() + CHECK_MS, wait: CHECK_MS });
          if (this.dropped.size > REOPENING_MAX) this.dropped.delete(this.dropped.keys().next().value!);
          if (p.role === "viewer") continue;
          if (m.op === "sync1") this.unsynced.set(m.doc, (this.unsynced.get(m.doc) ?? new Set()).add(p.from));
          else this.lost.add(m.doc);
          continue;
        }
        if (m.op === "sync1") {
          this.post(m.doc, "sync2", canvas.answer(m.data), CANVAS_TOO_BIG, TOO_BIG, m.id);
          // So the guest sends back what the host lacks.
          if (this.role === "host") this.post(m.doc, "sync1", Y.encodeStateVector(canvas.doc));
          if (this.role === "host" && canvas.withholds()) this.problem(TOO_BIG);
        } else if (this.role === "host" && "from" in p && p.role !== "owner") canvas.applyKeeping(m.data, REMOTE);
        else if (this.role === "host") canvas.apply(m.data, REMOTE);
        else Y.applyUpdate(canvas.doc, m.data, REMOTE);
        if (m.op === "sync2" && "from" in p) this.answered(m.doc, p.from, m.id);
        // Another window of theirs may have answered first, without what they drew where they pressed Send.
        for (const w of [...this.catching]) if (w.doc === m.doc && w.heard) w.done();
      } catch (e) {
        const from = "from" in p ? p.from : "the owner";
        if (!warned.has(`${p.doc}/${from}`)) console.warn(`yoke: a canvas part for ${p.doc} from ${from} couldn't be read and was dropped`, e);
        warned.add(`${p.doc}/${from}`);
      }
    }
  }

  /** Names this window in its answers. */
  private readonly window = messageId().slice(0, 8);

  /** Host: who is waited for to send what the host lacks of a canvas, the requests made since, and
   *  whether they answered one. */
  private readonly catching = new Set<{ doc: string; from: string; asks: Set<string>; heard: boolean; done: () => void }>();
  /** Host: how many pieces of each guest's answer have been taken in, while more are to come. */
  private readonly answering = new Map<string, number>();

  /** Host: ask for what this canvas lacks, and wait until guest `from` has answered and the edits
   *  their window said it `drew` are in; false when that takes over SYNCING_MS. Without `drew`,
   *  from an older Yoke, the answer is all there is to go by. */
  async caughtUp(doc: string, from: string, drew = ""): Promise<boolean> {
    const canvas = await this.open(doc);
    return new Promise((resolve) => {
      const settle = (whole: boolean) => {
        clearTimeout(timer);
        this.catching.delete(wait);
        resolve(whole);
      };
      const wait = { doc, from, asks: new Set<string>(), heard: false, done: () => void (canvas.has(drew) && settle(true)) };
      const timer = setTimeout(() => settle(false), SYNCING_MS);
      this.catching.add(wait);
      this.sync(doc, canvas);
    });
  }

  /** Host: guest `from`'s `sync2` with this id was taken in. Once its answer is whole, nobody waits for it. */
  private answered(doc: string, from: string, id: string) {
    const [, ask, window, n, of] = ANSWER.exec(id) ?? [];
    // A Yoke from before answers named their request: what it sends is taken as the whole answer.
    if (ask) {
      const key = `${from}/${window}/${ask}`;
      const before = n === "1" ? 0 : this.answering.get(key);
      this.answering.delete(key);
      // One went missing: the rest don't make it whole.
      if (before !== Number(n) - 1) return;
      if (Number(n) < Number(of)) {
        this.answering.set(key, Number(n));
        if (this.answering.size > ASSEMBLING_MAX) this.answering.delete(this.answering.keys().next().value!);
        return;
      }
    }
    const waiting = this.unsynced.get(doc);
    if (waiting?.delete(from) && !waiting.size) this.unsynced.delete(doc);
    // One that answers an earlier request may be from before their last edit.
    for (const w of this.catching) if (w.doc === doc && w.from === from && (!ask || w.asks.has(ask))) w.heard = true;
  }

  /** Host: answer a guest asking for `bead`'s canvases. Guest: hand the host's answer to whoever asked. */
  private async listed(bead: string, data: Uint8Array) {
    if (this.role === "host") {
      const ids = await this.list(bead);
      return this.post(bead, "list", new TextEncoder().encode(JSON.stringify(ids)));
    }
    const ids: unknown = JSON.parse(new TextDecoder().decode(data));
    if (!Array.isArray(ids) || !ids.every((x) => typeof x === "string")) return;
    for (const f of this.asking.get(bead) ?? []) f(ids);
  }

  private sync(doc: string, canvas: SharedCanvas) {
    this.post(doc, "sync1", Y.encodeStateVector(canvas.doc));
  }

  private changed(doc: string, e: Entry, update: Uint8Array, origin: unknown) {
    if (origin === SEED) return;
    if (this.role === "host" && !e.shown && origin !== RELOAD) {
      e.saver ??= new SaveQueue(async (s) => {
        e.writing++;
        try {
          await this.save(doc, s.text, s.empty);
          e.known = await this.hash(s.text);
        } finally {
          e.writing--;
          e.saved++;
        }
      }, (s) => {
        if (s.kind === "failed") this.problem(`Couldn't save a canvas of ${doc.split("/")[0]}: ${refusalWords(toUiError(s.error), { from: "the project folder", failed: "something went wrong." })}`);
      });
      e.saver.push({ text: e.canvas.text(), empty: e.canvas.empty() });
    }
    // A guest's change reaches the host, which passes it to every guest; a guest never passes one on.
    if (origin === REMOTE && this.role === "guest") return;
    e.pending.push(update);
    if (this.role === "guest" && !this.hostOnline) return;
    e.timer ??= setTimeout(() => this.flush(doc, e), BATCH_MS);
  }

  /** Send `doc`'s waiting changes now, without the batch delay; settles once the room took them,
   *  and any batch already on its way. Throws while a guest can't reach the host. */
  async flushNow(doc: string): Promise<void> {
    const e = this.docs.get(doc);
    e?.canvas.write();
    if (!e) return;
    if (this.role === "guest" && !this.hostOnline && e.pending.length) throw { kind: "unsent", message: "Yoke can't reach the owner right now, so they don't have your latest drawing yet" };
    clearTimeout(e.timer);
    const before = e.sending;
    await this.flush(doc, e);
    await before;
  }

  private flush(doc: string, e: Entry): Promise<void> | undefined {
    e.canvas.write();
    e.timer = undefined;
    if (!e.pending.length || (this.role === "guest" && !this.hostOnline)) return;
    const update = Y.mergeUpdates(e.pending);
    e.pending = [];
    // `post` reports a failed send itself, so this only ever settles: kept while in flight.
    const sent = this.post(doc, "update", update);
    e.sending = sent;
    void sent?.finally(() => {
      if (e.sending === sent) e.sending = undefined;
    });
    return sent;
  }

  /** Send a message; an update over MAX_BYTES goes as several smaller updates,
   *  all in one send so they leave in order. `ask` is the `sync1` it answers. Settles when the room
   *  took it, or not. */
  private post(doc: string, op: Op, data: Uint8Array, tooBig = CHANGE_TOO_BIG, itemTooBig = TOO_BIG, ask?: string): Promise<void> | undefined {
    const refuse = (m: string) => void this.problem(m);
    if (data.length > SHARED_MAX) return refuse(tooBig);
    const updates = op === "sync2" || op === "update" ? pieces(data, MAX_BYTES) : [data];
    if (!updates) return refuse(itemTooBig);
    const messages = updates.map((u, i) => split(doc, op, u, ask === undefined ? undefined : answerId(ask, this.window, i + 1, updates.length)));
    if (messages.some((m) => !m)) return refuse(itemTooBig);
    const parts = messages.flatMap((m) => m!);
    if (op === "sync1") for (const w of this.catching) if (w.doc === doc) w.asks.add(parts[0].id);
    return this.wire.send(parts).catch((err: unknown) => {
      // Lost: the next sync brings it. Say so only when the room refused it, not for a dropped connection.
      const message = err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err);
      if (!/no room|haven't joined/i.test(message)) this.problem(`The shared project didn't take a canvas change: ${message}`);
    });
  }
}
