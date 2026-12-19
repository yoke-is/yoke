// A project's live streams: the record of each one the host's Mac made, which the room keeps so it
// can refuse what a stream may not become. The relay never holds a stream's key; it keeps only the
// SHA-256 of the publish secret, the visibility, Hide sensitive data and the level the Mac says it
// redacted at.

export const STREAMS_TABLE =
  "CREATE TABLE IF NOT EXISTS streams (id TEXT PRIMARY KEY, visibility TEXT NOT NULL, domain TEXT, hide INTEGER NOT NULL, level TEXT NOT NULL, publish_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_frame_at INTEGER, ended INTEGER NOT NULL DEFAULT 0)";

/** Live streams a project may have at once. */
export const STREAMS_MAX = 3;

export type StreamVisibility = "anyone" | "members";
type Level = "none" | "floor" | "full";
type Row = { visibility: StreamVisibility; hide: number; level: Level; publish_hash: string; ended: number };

/** What the route answers: a status and, unless it is 204, a JSON body. */
export type StreamAnswer = { status: number; body?: Record<string, unknown> };

const HEX64 = /^[0-9a-f]{64}$/;
// Who can open it, widest last: only these widen or narrow.
const WIDTH: Record<StreamVisibility, number> = { members: 0, anyone: 1 };

const refused = (error: string, status: number): StreamAnswer => ({ status, body: { error } });
const view = (row: Pick<Row, "visibility" | "hide" | "level">): Record<string, unknown> =>
  ({ visibility: row.visibility, hide: row.hide === 1, level: row.level, viewers: 0 });

/** The SHA-256 of a publish secret, as hex: the secret is 32 bytes the Mac sends as hex. */
export async function publishHash(secret: string): Promise<string> {
  const bytes = new Uint8Array(secret.match(/../g)!.map((b) => parseInt(b, 16)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Compares two hex hashes without stopping at the first difference. */
function sameHash(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The level a stream must have been redacted at for its audience: members see the project as it is,
 *  anyone with the link only with Hide sensitive data on. */
function levelFor(visibility: StreamVisibility, hide: boolean): Level | null {
  if (visibility === "members") return hide ? null : "none";
  return hide ? "full" : null;
}

function row(sql: SqlStorage, id: string): Row | undefined {
  return sql.exec<Row>("SELECT visibility, hide, level, publish_hash, ended FROM streams WHERE id = ?", id).toArray()[0];
}

/** Records stream `id`, or answers a retry of the same create. Anyone with the link needs Hide,
 *  and a domain stream waits for its check, so neither can exist without what protects it. */
export function createStream(sql: SqlStorage, id: string, body: Record<string, unknown>, now: number): StreamAnswer {
  const { visibility, hide, level, publish_hash: hash } = body;
  if (Object.keys(body).length !== 4 || typeof hide !== "boolean" || typeof hash !== "string" || !HEX64.test(hash)) {
    return refused("bad_stream", 400);
  }
  if (visibility === "domain") return refused("visibility_unavailable", 400);
  if (visibility !== "anyone" && visibility !== "members") return refused("bad_stream", 400);
  if (visibility === "anyone" && !hide) return refused("needs_hide", 409);
  const needed = levelFor(visibility, hide);
  if (!needed || level !== needed) return refused("bad_stream", 400);
  sql.exec(STREAMS_TABLE);
  const had = row(sql, id);
  if (had) {
    // The Mac's retry of a create that landed: the same secret, never a second stream on the id.
    const same = !had.ended && had.publish_hash === hash && had.visibility === visibility && (had.hide === 1) === hide;
    return same ? { status: 200, body: view(had) } : refused("stream_id_used", 409);
  }
  if (sql.exec<{ n: number }>("SELECT count(*) AS n FROM streams WHERE ended = 0").one().n >= STREAMS_MAX) {
    return refused("too_many_streams", 409);
  }
  sql.exec(
    "INSERT INTO streams (id, visibility, hide, level, publish_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    id, visibility, hide ? 1 : 0, needed, hash, now,
  );
  return { status: 201, body: { visibility, hide, level: needed, viewers: 0 } };
}

/** Changes who can open stream `id`. Narrowing ends exposure and needs only the host; widening needs
 *  the publish secret too, and never takes a stream past what it was redacted for. */
export async function changeStream(sql: SqlStorage, id: string, body: Record<string, unknown>): Promise<StreamAnswer> {
  const { visibility, publish_secret: secret } = body;
  const fields = Object.keys(body).length;
  if (fields < 1 || fields > 2 || (fields === 2 && secret === undefined)) return refused("bad_stream", 400);
  if (secret !== undefined && (typeof secret !== "string" || !HEX64.test(secret))) return refused("bad_stream", 400);
  if (visibility === "domain") return refused("visibility_unavailable", 400);
  if (visibility !== "anyone" && visibility !== "members") return refused("bad_stream", 400);
  sql.exec(STREAMS_TABLE);
  const current = row(sql, id);
  if (!current || current.ended) return refused("not_found", 404);
  if (WIDTH[visibility] > WIDTH[current.visibility]) {
    // Its frames are only as hidden as when it was made: a members stream holds the project as is.
    if (current.level === "none" || current.hide !== 1) return refused("needs_hide", 409);
    if (typeof secret !== "string") return refused("needs_publish_secret", 403);
    const hash = await publishHash(secret);
    // Read again: the stream may have ended or changed while the hash was taken.
    const now = row(sql, id);
    if (!now || now.ended) return refused("not_found", 404);
    if (!sameHash(hash, now.publish_hash)) return refused("needs_publish_secret", 403);
  }
  sql.exec("UPDATE streams SET visibility = ? WHERE id = ? AND ended = 0", visibility, id);
  const after = row(sql, id);
  return after && !after.ended ? { status: 200, body: view(after) } : refused("not_found", 404);
}

/** Ends stream `id`: it never opens again, and its id is never reused. Ending one already ended is
 *  fine, so the Mac's retry succeeds. An id it never had is recorded as ended too, so a create that
 *  arrives late, after the Mac gave up on it, can't make a stream nobody knows of. */
export function endStream(sql: SqlStorage, id: string, now: number): StreamAnswer {
  sql.exec(STREAMS_TABLE);
  sql.exec(
    "INSERT INTO streams (id, visibility, hide, level, publish_hash, created_at, ended) VALUES (?, 'members', 0, 'none', '', ?, 1) ON CONFLICT (id) DO UPDATE SET ended = 1",
    id, now,
  );
  return { status: 204 };
}

/** Ends every stream, as when the project's creator deletes their account. A room that never
 *  streamed gets no table for it. */
export function endAllStreams(sql: SqlStorage) {
  const made = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'streams'").toArray().length > 0;
  if (made) sql.exec("UPDATE streams SET ended = 1");
}
