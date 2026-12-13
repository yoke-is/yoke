// A Yjs update too big for one room message, as several smaller updates that
// together say the same. Each piece is a whole Yjs update (version 1 format)
// holding some of the original's items, cut only between items; applied in
// order they give a peer what the whole update would. If one is lost, Yjs
// (MIT) holds back what builds on it, and the next sync brings it.
import * as Y from "yjs";

/** An unsigned LEB128 number, as Yjs writes counts, client ids and clocks. */
function varUint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push(0x80 | n % 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** One client's items, back to back from `clock` up to `end`. */
interface Run {
  client: number;
  clock: number;
  end: number;
  items: Uint8Array[];
}

/** Bytes a run's header can take: three numbers of at most eight bytes. */
const RUN_HEAD = 24;
/** An update's deletions when it has none. */
const NO_DELETES = new Uint8Array([0]);

/** An update holding `runs` and no deletions. */
function update(runs: Run[]): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array(varUint(runs.length))];
  for (const r of runs) parts.push(new Uint8Array([...varUint(r.items.length), ...varUint(r.client), ...varUint(r.clock)]), ...r.items);
  parts.push(NO_DELETES);
  return concat(parts);
}

/**
 * `whole` as updates of at most `max` bytes each, its deletions last; `[whole]`
 * when it already fits, and null when a single item is over `max` (a pasted
 * image bigger than one message).
 */
export function pieces(whole: Uint8Array, max: number): Uint8Array[] | null {
  if (whole.length <= max) return [whole];
  const { structs } = Y.decodeUpdate(whole);
  // Past the end of every item it holds: what's left of it there is its deletions alone.
  const ends = new Map<number, number>();
  for (const s of structs) ends.set(s.id.client, Math.max(ends.get(s.id.client) ?? 0, s.id.clock + s.length));
  const past = new Uint8Array([...varUint(ends.size), ...[...ends].flatMap(([client, clock]) => [...varUint(client), ...varUint(clock)])]);
  const deletes = Y.diffUpdate(whole, past);
  if (deletes.length > max) return null;
  const out: Uint8Array[] = [];
  let runs: Run[] = [];
  let size = 1 + NO_DELETES.length;
  for (const s of structs) {
    const e = new Y.UpdateEncoderV1();
    s.write(e, 0);
    const bytes = e.toUint8Array();
    if (1 + RUN_HEAD + bytes.length + NO_DELETES.length > max) return null;
    const last = runs.at(-1);
    const continues = !!last && last.client === s.id.client && last.end === s.id.clock;
    const grows = bytes.length + (continues ? 0 : RUN_HEAD);
    if (size + grows > max) {
      out.push(update(runs));
      runs = [];
      size = 1 + NO_DELETES.length;
    }
    const run = runs.at(-1);
    if (run && run.client === s.id.client && run.end === s.id.clock) {
      run.items.push(bytes);
      run.end += s.length;
      size += bytes.length;
    } else {
      runs.push({ client: s.id.client, clock: s.id.clock, end: s.id.clock + s.length, items: [bytes] });
      size += bytes.length + RUN_HEAD;
    }
  }
  if (runs.length) out.push(update(runs));
  out.push(deletes);
  return out;
}
