// A project's live streams: the record of each one its creator started, kept by the project's room
// on the server. A stream is a read-only view of the project, opened with a secret token; the
// server keeps only the token's SHA-256, never the token, and works out how much of the project
// to hide from who can watch it. Each stream ends 7 days after it starts unless stopped sooner.

export const STREAMS_TABLE =
  "CREATE TABLE IF NOT EXISTS streams (id TEXT PRIMARY KEY, visibility TEXT NOT NULL, domain TEXT, hide INTEGER NOT NULL, level TEXT NOT NULL, token_hash TEXT, state TEXT NOT NULL DEFAULT 'live', created_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, ended INTEGER NOT NULL DEFAULT 0, state_change INTEGER NOT NULL DEFAULT 0, visibility_change INTEGER NOT NULL DEFAULT 0)";

/** Live streams a project may have at once. */
export const STREAMS_MAX = 3;
/** How long a stream lasts: a forgotten link can't show a project for good. */
export const STREAM_LIFE_MS = 7 * 24 * 3600_000;

export type StreamVisibility = "anyone" | "members";
export type StreamState = "live" | "paused";
type Level = "none" | "floor" | "full";
type Row = { id: string; visibility: StreamVisibility; hide: number; level: Level; token_hash: string | null; state: StreamState; ends_at: number; ended: number; state_change: number; visibility_change: number };

/** What a route answers: a status, a JSON body unless it is 204, and the change members are told
 *  of, when there is one. */
export type StreamAnswer = { status: number; body?: Record<string, unknown>; event?: { id: string; data: StreamEvent } };
/** A `stream` event in the project's log: never the token or its hash. */
export type StreamEvent = { visibility: StreamVisibility; hide: boolean; state: StreamState | "ended" };

const HEX64 = /^[0-9a-f]{64}$/;
// Who can open it, widest last.
const WIDTH: Record<StreamVisibility, number> = { members: 0, anyone: 1 };
const STATES: readonly string[] = ["live", "paused"];

const refused = (error: string, status: number): StreamAnswer => ({ status, body: { error } });
const view = (row: Pick<Row, "visibility" | "hide" | "level" | "state" | "ends_at">, viewers = 0): Record<string, unknown> =>
  ({ visibility: row.visibility, hide: row.hide === 1, level: row.level, state: row.state, ends_at: row.ends_at, viewers });
const told = (id: string, row: Pick<Row, "visibility" | "hide">, state: StreamEvent["state"]) =>
  ({ id, data: { visibility: row.visibility, hide: row.hide === 1, state } });

/** The SHA-256 of a stream token, as hex: the token is 32 bytes the Mac writes as hex. */
export async function tokenHash(token: string): Promise<string> {
  const bytes = new Uint8Array(token.match(/../g)!.map((b) => parseInt(b, 16)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The level every read of a stream is redacted at: members see the project as it is, anyone
 *  with the link only with Hide sensitive data on. The server's alone: what a client says is never
 *  taken for it. */
function levelFor(visibility: StreamVisibility, hide: boolean): Level {
  return visibility === "members" ? "none" : hide ? "full" : "floor";
}

/** Makes the table, and ends every stream the earlier routes made: those kept a publish secret and
 *  a level the Mac chose, and none of them can be opened by a token. Each id stays ended. */
function ready(sql: SqlStorage) {
  const columns = sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('streams')").toArray().map((c) => c.name);
  if (columns.length && !columns.includes("token_hash")) {
    const ids = sql.exec<{ id: string; created_at: number }>("SELECT id, created_at FROM streams").toArray();
    sql.exec("DROP TABLE streams");
    sql.exec(STREAMS_TABLE);
    for (const { id, created_at } of ids) {
      sql.exec("INSERT INTO streams (id, visibility, hide, level, created_at, ends_at, ended) VALUES (?, 'members', 0, 'none', ?, ?, 1)", id, created_at, created_at);
    }
    return;
  }
  sql.exec(STREAMS_TABLE);
  for (const c of ["state_change", "visibility_change"]) {
    if (columns.length && !columns.includes(c)) sql.exec(`ALTER TABLE streams ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`);
  }
}

/** Ends what reached its end: its token goes, so it never opens again. */
function expire(sql: SqlStorage, now: number) {
  sql.exec("UPDATE streams SET ended = 1, token_hash = NULL WHERE ended = 0 AND ends_at <= ?", now);
}

function row(sql: SqlStorage, id: string): Row | undefined {
  return sql.exec<Row>("SELECT id, visibility, hide, level, token_hash, state, ends_at, ended, state_change, visibility_change FROM streams WHERE id = ?", id).toArray()[0];
}

/** Whether this room ever had a stream: a room that didn't gets no table for being asked. */
const made = (sql: SqlStorage) => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'streams'").toArray().length > 0;

/** A stream that can still be watched. */
export type OpenStream = Row & { token_hash: string };

/** Stream `id` as it is now, or undefined once it has ended or run out of time. Read only: a viewer asks. */
export function openStream(sql: SqlStorage, id: string, now: number): OpenStream | undefined {
  if (!made(sql)) return undefined;
  ready(sql);
  const found = row(sql, id);
  return found && !found.ended && found.ends_at > now && found.token_hash ? (found as OpenStream) : undefined;
}

/** The project's streams that haven't ended, for its creator's Mac: who can watch each, whether it
 *  is paused, when it ends and how many watch it now (`viewers`). */
export function listStreams(sql: SqlStorage, now: number, viewers: (id: string) => number): StreamAnswer {
  ready(sql);
  expire(sql, now);
  const rows = sql.exec<Row>("SELECT id, visibility, hide, level, token_hash, state, ends_at, ended FROM streams WHERE ended = 0 ORDER BY created_at").toArray();
  return { status: 200, body: { streams: rows.map((r) => ({ id: r.id, ...view(r, viewers(r.id)) })) } };
}

/** Whether the project has a stream that hasn't ended, paused ones too. */
export function anyStream(sql: SqlStorage, now: number): boolean {
  ready(sql);
  return sql.exec("SELECT 1 FROM streams WHERE ended = 0 AND ends_at > ? LIMIT 1", now).toArray().length > 0;
}

/** Records stream `id`, or answers a retry of the same create. Anyone with the link needs Hide,
 *  and a domain stream waits for its check, so neither can exist without what protects it. */
export function createStream(sql: SqlStorage, id: string, body: Record<string, unknown>, now: number): StreamAnswer {
  const { visibility, hide, token_hash: hash } = body;
  // An older Mac's create names a level and a publish secret: neither is taken from anyone now.
  if (Object.keys(body).some((k) => k !== "visibility" && k !== "hide" && k !== "token_hash")) return refused("bad_stream", 400);
  if (typeof hide !== "boolean" || typeof hash !== "string" || !HEX64.test(hash)) return refused("bad_stream", 400);
  if (visibility === "domain") return refused("visibility_unavailable", 400);
  if (visibility !== "anyone" && visibility !== "members") return refused("bad_stream", 400);
  if (visibility === "anyone" && !hide) return refused("needs_hide", 409);
  // A members stream has no Hide: members see the project as it is.
  if (visibility === "members" && hide) return refused("bad_stream", 400);
  ready(sql);
  expire(sql, now);
  const had = row(sql, id);
  if (had) {
    // The Mac's retry of a create that landed: the same token, never a second stream on the id.
    const same = !had.ended && had.token_hash === hash && had.visibility === visibility && (had.hide === 1) === hide;
    return same ? { status: 200, body: view(had) } : refused("stream_id_used", 409);
  }
  if (sql.exec<{ n: number }>("SELECT count(*) AS n FROM streams WHERE ended = 0").one().n >= STREAMS_MAX) {
    return refused("too_many_streams", 409);
  }
  const level = levelFor(visibility, hide);
  const ends = now + STREAM_LIFE_MS;
  sql.exec(
    "INSERT INTO streams (id, visibility, hide, level, token_hash, state, created_at, ends_at) VALUES (?, ?, ?, ?, ?, 'live', ?, ?)",
    id, visibility, hide ? 1 : 0, level, hash, now, ends,
  );
  const stream = { visibility: visibility as StreamVisibility, hide: hide ? 1 : 0, level, state: "live" as const, ends_at: ends };
  return { status: 201, body: view(stream), event: told(id, stream, "live") };
}

/** Changes who can watch stream `id`, or pauses or resumes it. Each read is redacted at the
 *  stream's level then, so widening exposes nothing it sent before; anyone with the link still
 *  needs Hide, so a members stream never widens to anyone. A pause, and a narrowing to members, end
 *  exposure, so they are always taken: each gets the next number of its kind, which the answer says,
 *  also when it changes nothing. A resume or a widening names in `undoes` the one it undoes, and is
 *  taken only while that is the newest, so one held up on the way can't undo a later Stop. No
 *  clock is asked. */
export function changeStream(sql: SqlStorage, id: string, body: Record<string, unknown>, now: number): StreamAnswer {
  const { visibility, state, undoes } = body;
  if ((visibility === undefined) === (state === undefined)) return refused("bad_stream", 400);
  if (visibility === "domain") return refused("visibility_unavailable", 400);
  if (visibility !== undefined && visibility !== "anyone" && visibility !== "members") return refused("bad_stream", 400);
  if (state !== undefined && (typeof state !== "string" || !STATES.includes(state))) return refused("bad_stream", 400);
  const closes = state === "paused" || visibility === "members";
  if (!closes && Object.keys(body).some((k) => k !== "visibility" && k !== "state" && k !== "undoes")) return refused("bad_stream", 400);
  if (!closes && (!Number.isSafeInteger(undoes) || (undoes as number) < 0)) return refused("bad_stream", 400);
  ready(sql);
  expire(sql, now);
  const current = row(sql, id);
  if (!current || current.ended) return refused("not_found", 404);
  if (visibility !== undefined && WIDTH[visibility] > WIDTH[current.visibility] && current.hide !== 1) return refused("needs_hide", 409);
  const kind = visibility !== undefined ? "visibility_change" : "state_change";
  const same = visibility !== undefined ? visibility === current.visibility : state === current.state;
  if (!closes && !same && undoes !== current[kind]) return refused("late_change", 409);
  const number = closes ? current[kind] + 1 : current[kind];
  if (closes) sql.exec(`UPDATE streams SET ${kind} = ? WHERE id = ?`, number, id);
  if (same) return { status: 200, body: { ...view(current), number } };
  if (visibility !== undefined) sql.exec("UPDATE streams SET visibility = ?, level = ? WHERE id = ?", visibility, levelFor(visibility, current.hide === 1), id);
  else sql.exec("UPDATE streams SET state = ? WHERE id = ?", state as string, id);
  const after = row(sql, id)!;
  return { status: 200, body: { ...view(after), number }, event: told(id, after, after.state) };
}

/** Ends stream `id`: it never opens again, its token's hash goes, and its id is never reused.
 *  Ending one already ended is fine, so the Mac's retry succeeds. An id it never had is recorded
 *  as ended too, so a create that arrives late, after the Mac gave up on it, can't make a stream
 *  nobody knows of. */
export function endStream(sql: SqlStorage, id: string, now: number): StreamAnswer {
  ready(sql);
  const had = row(sql, id);
  sql.exec(
    "INSERT INTO streams (id, visibility, hide, level, created_at, ends_at, ended) VALUES (?, 'members', 0, 'none', ?, ?, 1) ON CONFLICT (id) DO UPDATE SET ended = 1, token_hash = NULL",
    id, now, now,
  );
  return had && !had.ended ? { status: 204, event: told(id, had, "ended") } : { status: 204 };
}

/** Ends every stream, as when the project's creator deletes their account. A room that never
 *  streamed gets no table for it. */
export function endAllStreams(sql: SqlStorage) {
  if (made(sql)) {
    ready(sql);
    sql.exec("UPDATE streams SET ended = 1, token_hash = NULL");
  }
}
