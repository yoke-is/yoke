// Who else is on a shared canvas: each person's pointer and selection. They
// travel as presence, which the relay never stores, so only the newest counts:
// this window sends at most ten a second, repeats its last now and then so it
// doesn't fade on the others' screens, and drops anyone not heard from lately.

/** Where a pointer is and what is selected; `doc` is `bead/canvas`, or null once it left every canvas. */
export interface Cursor {
  doc: string | null;
  x: number;
  y: number;
  sel: string[];
}

/** Someone's cursor, as the host passed it on. */
export interface Seen {
  from: string;
  name: string;
  cursor: Cursor;
}

/** Someone on a canvas, as an editor draws them. */
export interface Peer {
  id: string;
  name: string;
  x: number;
  y: number;
  sel: string[];
}

/** At most one cursor per this long: ten a second. */
export const SEND_MS = 100;
/** A cursor that stays still is sent again this often, so it isn't taken for gone. */
export const REPEAT_MS = 3000;
/** Someone not heard from for this long has gone. */
export const GONE_MS = 10_000;

export interface Clock {
  now(): number;
  setTimeout(f: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (f, ms) => setTimeout(f, ms),
  clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

/** Same pointer and selection. */
function same(a: Cursor | null, b: Cursor): boolean {
  return !!a && a.doc === b.doc && a.x === b.x && a.y === b.y && a.sel.length === b.sel.length && a.sel.every((s, i) => s === b.sel[i]);
}

/** One room's cursors on this Mac: this window's going out, everyone else's coming in. */
export class Presence {
  private others = new Map<string, Seen & { at: number }>();
  private listeners = new Map<string, Set<(peers: Peer[]) => void>>();
  private mine: Cursor | null = null;
  private sentAt = -Infinity;
  private lastSent: Cursor | null = null;
  private timer: unknown = null;
  private sweep: unknown = null;

  constructor(
    private readonly send: (c: Cursor) => Promise<void>,
    private readonly clock: Clock = realClock,
  ) {}

  /** This window's pointer or selection moved on canvas `doc`. */
  move(doc: string, x: number, y: number, sel: readonly string[]) {
    this.mine = { doc, x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, sel: [...sel].sort() };
    this.schedule();
  }

  /** This window no longer shows canvas `doc`: the others take its cursor down at once. */
  leave(doc: string) {
    if (this.mine?.doc !== doc) return;
    this.mine = { doc: null, x: 0, y: 0, sel: [] };
    this.schedule();
  }

  /** Cursors the host passed on. */
  receive(seen: readonly Seen[]) {
    const touched = new Set<string>();
    for (const s of seen) {
      const before = this.others.get(s.from)?.cursor.doc;
      if (before) touched.add(before);
      if (s.cursor.doc) {
        this.others.set(s.from, { ...s, at: this.clock.now() });
        touched.add(s.cursor.doc);
      } else this.others.delete(s.from);
    }
    for (const doc of touched) this.tell(doc);
    this.armSweep();
  }

  /** The others on canvas `doc` now. */
  peers(doc: string): Peer[] {
    const now = this.clock.now();
    return [...this.others.values()]
      .filter((s) => s.cursor.doc === doc && now - s.at < GONE_MS)
      .map((s) => ({ id: s.from, name: s.name, x: s.cursor.x, y: s.cursor.y, sel: s.cursor.sel }));
  }

  /** `f` hears who is on canvas `doc` each time that changes; returns a function that stops it. */
  onPeers(doc: string, f: (peers: Peer[]) => void): () => void {
    const set = this.listeners.get(doc) ?? new Set();
    set.add(f);
    this.listeners.set(doc, set);
    return () => {
      set.delete(f);
      if (!set.size) this.listeners.delete(doc);
    };
  }

  /** Stop every timer: the room closed. */
  dispose() {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    if (this.sweep !== null) this.clock.clearTimeout(this.sweep);
    this.timer = this.sweep = null;
    this.mine = null;
  }

  private tell(doc: string) {
    const set = this.listeners.get(doc);
    if (!set?.size) return;
    const peers = this.peers(doc);
    for (const f of set) f(peers);
  }

  /** Send the newest cursor as soon as the rate allows, then repeat it while it stays on a canvas. */
  private schedule() {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    const mine = this.mine;
    if (!mine) return;
    const now = this.clock.now();
    const repeat = same(this.lastSent, mine);
    const wait = repeat ? Math.max(0, this.sentAt + REPEAT_MS - now) : Math.max(0, this.sentAt + SEND_MS - now);
    this.timer = this.clock.setTimeout(() => this.flush(), wait);
  }

  private flush() {
    this.timer = null;
    const mine = this.mine;
    if (!mine) return;
    this.sentAt = this.clock.now();
    this.lastSent = mine;
    this.send(mine).catch(() => {});
    // Off every canvas: said once, not repeated.
    if (mine.doc) this.schedule();
    else this.mine = null;
  }

  /** Take down anyone gone quiet, checking again while anyone is left. */
  private armSweep() {
    if (this.sweep !== null || !this.others.size) return;
    this.sweep = this.clock.setTimeout(() => {
      this.sweep = null;
      const now = this.clock.now();
      const gone = new Set<string>();
      for (const [from, s] of this.others)
        if (now - s.at >= GONE_MS) {
          this.others.delete(from);
          if (s.cursor.doc) gone.add(s.cursor.doc);
        }
      for (const doc of gone) this.tell(doc);
      this.armSweep();
    }, GONE_MS / 4);
  }
}
