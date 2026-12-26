// What a drawn message was made from, so a redraw makes again only the messages it changes. While
// one is being made, what it asks about the rest of its thread goes through `read`, which notes the
// question and the answer; the message stands while the same questions get the same answers.

interface Read { ask: () => unknown; answer: unknown }
/** What was noted while a message was made. */
export interface Made { reads: Read[]; later: (() => boolean | void)[]; keeps: boolean }

let making: Made | null = null;

/** Run `make`, noting what it reads. `keeps`: whether the message may stand on that at the next
 *  redraw; one that won't may read as it likes. */
export function noting<T>(keeps: boolean, make: () => T): { value: T; made: Made } {
  const made: Made = { reads: [], later: [], keeps };
  const outer = making;
  making = made;
  try {
    return { value: make(), made };
  } finally {
    making = outer;
  }
}

/** What `ask` answers, noted for the message being made, if one is. It is asked again on each redraw,
 *  so it looks things up anew, and answers in plain values: a Set or Map changed in place would
 *  always equal itself. */
export function read<T>(ask: () => T): T {
  const made = making;
  if (!made) return ask();
  making = null;
  try {
    const answer = ask();
    if (import.meta.env.DEV) mustBePlain(answer);
    made.reads.push({ ask, answer });
    return answer;
  } finally {
    making = made;
  }
}

/** Run `paint`, which reads what every redraw paints again on a kept message, so nothing is noted. */
export function repainted(paint: () => void) {
  const made = making;
  making = null;
  try {
    paint();
  } finally {
    making = made;
  }
}

/** Have `next` run when a new event reaches the thread of the message being made, for what a part of
 *  it looks up by itself once drawn. True from it has the whole message made again. */
export function onNextEvent(next: () => boolean | void) {
  making?.later.push(next);
}

/** Runs what is to run on the thread's next event. False when a part of the message says to make it again. */
export const eventCame = (made: Made): boolean => made.later.filter((next) => next()).length === 0;

/** Whether everything read while making it would be answered the same now. */
export const stillTrue = (made: Made): boolean => made.reads.every(({ ask, answer }) => same(ask(), answer));

/** Whether two plain values say the same; a field left out is one that is undefined. */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((x, i) => same(x, (b as unknown[])[i]));
  const [x, y] = [a, b] as Record<string, unknown>[];
  for (const k in x) if (!same(x[k], y[k])) return false;
  for (const k in y) if (y[k] !== undefined && !(k in x)) return false;
  return true;
}

function mustBePlain(v: unknown) {
  if (typeof v === "function") throw new Error("read() answered with a function: answer in plain values.");
  if (typeof v !== "object" || !v) return;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) throw new Error(`read() answered with a ${proto.constructor?.name}: answer in plain values.`);
  for (const x of Object.values(v)) mustBePlain(x);
}

/** A map a message may read only through `read` while it is made. Read directly, the message would go
 *  on showing what it said then, so in development and tests that throws. */
class ReadThrough<K, V> extends Map<K, V> {
  override get(key: K): V | undefined {
    if (making?.keeps) throw new Error(`A message being made read ${String(key)}'s events directly: use read() (src/messageReads.ts).`);
    return super.get(key);
  }
}

export const onlyThroughRead = <K, V>(): Map<K, V> => (import.meta.env.DEV ? new ReadThrough<K, V>() : new Map<K, V>());
