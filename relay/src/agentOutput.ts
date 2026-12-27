// What a project keeps of its agents' output, as their Macs send it (nodeData.ts): in parts, each found by where
// it begins in that agent's output. Who may send or read any of it is the room's to check.

/** One agent on one of a person's Macs. */
export interface OutputOf { user: string; node: string; agent: string }

const HOUR_MS = 60 * 60 * 1000;
/** How long each part is kept after it arrives. */
const OUTPUT_KEEP_MS = 30 * 24 * HOUR_MS;
/** The most kept of one person's agents in a project. Past it their own oldest parts go, never anyone else's. */
const OUTPUT_MAX_BYTES = 64 * 1024 * 1024;
/** The most one read gives. */
const OUTPUT_PAGE_BYTES = 1024 * 1024;
/** Parts that follow each other within the hour are kept as one up to this size: an agent that prints a
 *  line at a time would otherwise leave a row for each. */
const JOINED_BYTES = 64 * 1024;

function base64(bytes: Uint8Array): string {
  let binary = "";
  // In pieces: a call takes only so many arguments.
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

/** Every method that writes is called inside a transaction. */
export class AgentOutputs {
  constructor(private sql: SqlStorage) {}

  /** Keeps `data`, which begins at `start` in the agent's output, in place of anything kept from there on:
   *  a part whose acknowledgement was lost comes again, longer when the agent has printed more since.
   *  `channel` is the one the agent works in, or null when its Mac doesn't say. An agent's output is all of
   *  one channel: what was kept under another goes, so naming a new one never opens it to more people. */
  keep(of: OutputOf, channel: string | null, start: number, data: Uint8Array, now: number) {
    if (!data.length) return;
    const had = this.channel(of);
    if (had !== undefined && had !== channel) this.delete(of);
    const { id } = this.sql
      .exec<{ id: number }>("INSERT INTO outputs (user, node, agent, channel, bytes, at) VALUES (?, ?, ?, ?, 0, ?) ON CONFLICT DO UPDATE SET at = excluded.at RETURNING id", of.user, of.node, of.agent, channel, now)
      .one();
    let added = data.length;
    for (const { size } of this.sql.exec<{ size: number }>("DELETE FROM output_parts WHERE output = ? AND start >= ? RETURNING size", id, start).toArray()) added -= size;
    const before = this.sql.exec<{ id: number; start: number; size: number; at: number }>("SELECT id, start, size, at FROM output_parts WHERE output = ? ORDER BY start DESC LIMIT 1", id).toArray()[0];
    const end = before ? before.start + before.size : 0;
    const left = before ? Math.min(before.size, start - before.start) : 0;
    const joins = !!before && end >= start && left + data.length <= JOINED_BYTES && now - before.at < HOUR_MS;
    if (before && (joins || left < before.size)) {
      const had = new Uint8Array(this.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM output_parts WHERE id = ?", before.id).one().data).subarray(0, left);
      const whole = new Uint8Array(left + (joins ? data.length : 0));
      whole.set(had);
      if (joins) whole.set(data, left);
      this.sql.exec("UPDATE output_parts SET data = ?, size = ? WHERE id = ?", whole, whole.length, before.id);
      added -= before.size - left;
    }
    if (!joins) this.sql.exec("INSERT INTO output_parts (output, user, start, size, at, data) VALUES (?, ?, ?, ?, ?, ?)", id, of.user, start, data.length, now, data);
    this.sql.exec("UPDATE outputs SET bytes = bytes + ? WHERE id = ?", added, id);
    let over = this.sql.exec<{ n: number }>("SELECT sum(bytes) AS n FROM outputs WHERE user = ?", of.user).one().n - OUTPUT_MAX_BYTES;
    while (over > 0) {
      const went = this.drop("id = (SELECT id FROM output_parts WHERE user = ? ORDER BY id LIMIT 1)", of.user);
      if (!went) break;
      over -= went;
    }
  }

  /** Deletes the parts `where` finds, and the agents left with none. How many bytes went. */
  private drop(where: string, ...args: (string | number)[]): number {
    const gone = new Map<number, number>();
    for (const { output, size } of this.sql.exec<{ output: number; size: number }>(`DELETE FROM output_parts WHERE ${where} RETURNING output, size`, ...args).toArray()) {
      gone.set(output, (gone.get(output) ?? 0) + size);
    }
    let bytes = 0;
    for (const [output, size] of gone) {
      bytes += size;
      this.sql.exec("UPDATE outputs SET bytes = bytes - ? WHERE id = ?", size, output);
      this.sql.exec("DELETE FROM outputs WHERE id = ? AND bytes <= 0", output);
    }
    return bytes;
  }

  /** Whose output is kept, the latest heard from first. */
  list(): (OutputOf & { channel: string | null; bytes: number; at: number })[] {
    return this.sql.exec<{ user: string; node: string; agent: string; channel: string | null; bytes: number; at: number }>("SELECT user, node, agent, channel, bytes, at FROM outputs ORDER BY at DESC, id DESC").toArray();
  }

  /** The channel an agent's output is of, null when its Mac didn't say, or undefined when none is kept. */
  channel(of: OutputOf): string | null | undefined {
    return this.sql.exec<{ channel: string | null }>("SELECT channel FROM outputs WHERE user = ? AND node = ? AND agent = ?", of.user, of.node, of.agent).toArray()[0]?.channel;
  }

  private id(of: OutputOf): number | undefined {
    return this.sql.exec<{ id: number }>("SELECT id FROM outputs WHERE user = ? AND node = ? AND agent = ?", of.user, of.node, of.agent).toArray()[0]?.id;
  }

  /** An agent's output from `since` on, at most a page and never across a gap: `start` says where what it
   *  gives begins, past `since` when nothing is kept from there. Null when nothing of the agent's is kept. */
  read(of: OutputOf, since: number): { start: number; end: number; more: boolean; data: string } | null {
    const output = this.id(of);
    if (output === undefined) return null;
    const got: Uint8Array[] = [];
    let [start, end, room, more] = [since, since, OUTPUT_PAGE_BYTES, false];
    const rows = this.sql.exec<{ start: number; size: number; data: ArrayBuffer }>(
      "SELECT start, size, data FROM output_parts WHERE output = ?1 AND start >= coalesce((SELECT max(start) FROM output_parts WHERE output = ?1 AND start <= ?2), 0) ORDER BY start", output, since);
    for (const row of rows) {
      if (row.start + row.size <= since) continue;
      if (!got.length) start = end = Math.max(since, row.start);
      if (row.start > end || !room) {
        more = true;
        break;
      }
      const data = new Uint8Array(row.data).subarray(end - row.start).subarray(0, room);
      got.push(data);
      end += data.length;
      room -= data.length;
      more = end < row.start + row.size;
      if (more) break;
    }
    const whole = new Uint8Array(end - start);
    let at = 0;
    for (const data of got) {
      whole.set(data, at);
      at += data.length;
    }
    return { start, end, more, data: base64(whole) };
  }

  /** Deletes everything kept of an agent's output. Whether there was any. */
  delete(of: OutputOf): boolean {
    const output = this.id(of);
    return output !== undefined && this.drop("output = ?", output) > 0;
  }

  /** Deletes everything kept of a person's agents. */
  forget(user: string) {
    this.drop("user = ?", user);
  }

  /** Deletes what has been kept its time. Parts are numbered as they come, so the oldest have the lowest ids. */
  expire(now: number) {
    if (this.due() > now) return;
    const next = this.sql.exec<{ id: number }>("SELECT id FROM output_parts WHERE at > ? ORDER BY id LIMIT 1", now - OUTPUT_KEEP_MS).toArray()[0];
    this.drop("id < ?", next?.id ?? Number.MAX_SAFE_INTEGER);
  }

  /** When the oldest part has been kept its time, or Infinity. */
  due(): number {
    const oldest = this.sql.exec<{ at: number }>("SELECT at FROM output_parts ORDER BY id LIMIT 1").toArray()[0];
    return oldest ? oldest.at + OUTPUT_KEEP_MS : Infinity;
  }
}
