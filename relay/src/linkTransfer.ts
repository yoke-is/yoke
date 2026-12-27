// The hand-over transfer of Link a device (docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md,
// §12): once a person's code is confirmed, their old Mac answers their new Mac's asks through it, one
// at a time. One per Clerk user, kept in their Directory. It goes TRANSFER_MS after its Open,
// whatever happens in it. The relay checks no signature and reads nothing in a record: it files
// each by the few numbers sent beside it, and the Macs trust only what the other one signed.

import { verifyToken } from "./clerk";
import { jsonWithin, MAX_JSON_BYTES } from "./body";
import type { Env } from "./index";
import type { Side } from "./link";

export const TRANSFER_TABLES = `
  CREATE TABLE IF NOT EXISTS link_transfer (one INTEGER PRIMARY KEY CHECK (one = 1), id TEXT NOT NULL, open TEXT NOT NULL, at INTEGER NOT NULL,
    n INTEGER NOT NULL DEFAULT 0, ask TEXT, answer TEXT, chunks INTEGER);
  CREATE TABLE IF NOT EXISTS link_chunks (place INTEGER PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS link_ended (id TEXT PRIMARY KEY, at INTEGER NOT NULL, new TEXT, old TEXT);
`;
export const TRANSFER_MS = 30 * 60 * 1000;
/** Ids kept as ended, each for TRANSFER_MS from when it first was. */
export const ENDED_MAX = 20;
export const CHUNK_MAX = 65_536;
export const CHUNKS_MAX = 32;
/** A request with a chunk; every other one here stops at MAX_JSON_BYTES. */
export const CHUNK_REQUEST_MAX = 70 * 1024;

export type Write =
  | { kind: "open"; record: string }
  | { kind: "ask"; n: number; record: string }
  | { kind: "answer"; n: number; chunks: number; record: string }
  | { kind: "chunk"; n: number; place: number; data: string }
  | { kind: "end"; side: Side; record: string };
/** `taken` also for a write the same as one already held. Every other answer changed nothing:
 *  `ended`, the id is kept as ended; `gone`, no transfer with that id is held; `stale`, not the
 *  current ask; `conflict`, another record holds that place; `too_many`, ENDED_MAX ids are kept. */
export type Put = "taken" | "ended" | "gone" | "stale" | "conflict" | "bad_place" | "too_many";

export type Read = {
  open: string | null;
  expires: number | null;
  ask: { n: number; record: string } | null;
  answer: { n: number; chunks: number; record: string } | null;
  chunk: string | null;
  ended: { new: string | null; old: string | null } | null;
};

type Held = { id: string; open: string; at: number; n: number; ask: string | null; answer: string | null; chunks: number | null };

const drop = (sql: SqlStorage) => {
  sql.exec("DELETE FROM link_transfer");
  sql.exec("DELETE FROM link_chunks");
};

/** The transfer held, once whatever is due has gone. */
function held(sql: SqlStorage, now: number): Held | null {
  sql.exec("DELETE FROM link_ended WHERE at <= ?", now - TRANSFER_MS);
  const t = sql.exec<Held>("SELECT id, open, at, n, ask, answer, chunks FROM link_transfer").toArray()[0];
  if (t && now >= t.at + TRANSFER_MS) {
    drop(sql);
    return null;
  }
  return t ?? null;
}

/** When the next thing here is due to go, or null when nothing is kept. What is due goes now. */
export function transferExpiry(sql: SqlStorage, now: number): number | null {
  const t = held(sql, now);
  const ended = sql.exec<{ at: number | null }>("SELECT min(at) AS at FROM link_ended").one().at;
  const starts = [t?.at, ended].filter((at) => at != null);
  return starts.length ? Math.min(...starts) + TRANSFER_MS : null;
}

export function transferPut(sql: SqlStorage, id: string, w: Write, now: number): Put {
  const t = held(sql, now);
  const mine = t?.id === id ? t : null;
  const kept = sql.exec<{ new: string | null; old: string | null }>("SELECT new, old FROM link_ended WHERE id = ?", id).toArray()[0];
  const full = () => sql.exec<{ c: number }>("SELECT count(*) AS c FROM link_ended").one().c >= ENDED_MAX;

  if (w.kind === "end") {
    if (kept) {
      const before = kept[w.side];
      if (before !== null) return before === w.record ? "taken" : "ended";
    } else {
      if (!mine && full()) return "too_many";
      sql.exec("INSERT INTO link_ended (id, at) VALUES (?, ?)", id, now);
    }
    sql.exec(w.side === "new" ? "UPDATE link_ended SET new = ? WHERE id = ?" : "UPDATE link_ended SET old = ? WHERE id = ?", w.record, id);
    if (mine) drop(sql);
    return "taken";
  }
  if (kept) return "ended";
  if (w.kind === "open") {
    if (mine) return mine.open === w.record ? "taken" : "conflict";
    if (full()) return "too_many";
    // So a late repeat of the Open this one replaces can't delete it.
    if (t) sql.exec("INSERT INTO link_ended (id, at) VALUES (?, ?)", t.id, now);
    drop(sql);
    sql.exec("INSERT INTO link_transfer (one, id, open, at) VALUES (1, ?, ?, ?)", id, w.record, now);
    return "taken";
  }
  if (!mine) return "gone";
  if (w.kind === "ask") {
    if (w.n === mine.n) return mine.ask === w.record ? "taken" : "stale";
    if (w.n < mine.n) return "stale";
    sql.exec("UPDATE link_transfer SET n = ?, ask = ?, answer = NULL, chunks = NULL", w.n, w.record);
    sql.exec("DELETE FROM link_chunks");
    return "taken";
  }
  if (w.n !== mine.n) return "stale";
  if (w.kind === "answer") {
    if (mine.answer !== null) return mine.answer === w.record && mine.chunks === w.chunks ? "taken" : "conflict";
    sql.exec("UPDATE link_transfer SET answer = ?, chunks = ?", w.record, w.chunks);
    return "taken";
  }
  // The answer comes first: it says how many places there are.
  if (mine.chunks === null || w.place >= mine.chunks) return "bad_place";
  const there = sql.exec<{ data: string }>("SELECT data FROM link_chunks WHERE place = ?", w.place).toArray()[0];
  if (there) return there.data === w.data ? "taken" : "conflict";
  sql.exec("INSERT INTO link_chunks (place, data) VALUES (?, ?)", w.place, w.data);
  return "taken";
}

/** What is held for `id`: the ask and its answer only when numbered above `after`, and the chunk at
 *  `place` of that answer. */
export function transferRead(sql: SqlStorage, id: string, after: number, place: number | null, now: number): Read {
  const t = held(sql, now);
  const ended = sql.exec<{ new: string | null; old: string | null }>("SELECT new, old FROM link_ended WHERE id = ?", id).toArray()[0] ?? null;
  if (t?.id !== id) return { open: null, expires: null, ask: null, answer: null, chunk: null, ended };
  const newer = t.n > after;
  const chunk = newer && place !== null ? sql.exec<{ data: string }>("SELECT data FROM link_chunks WHERE place = ?", place).toArray()[0]?.data : undefined;
  return {
    open: t.open,
    expires: t.at + TRANSFER_MS,
    ask: newer && t.ask !== null ? { n: t.n, record: t.ask } : null,
    answer: newer && t.answer !== null ? { n: t.n, chunks: t.chunks!, record: t.answer } : null,
    chunk: chunk ?? null,
    ended,
  };
}

const answer = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const STATUS: Record<Put, number> = { taken: 200, ended: 410, gone: 404, stale: 409, conflict: 409, bad_place: 400, too_many: 409 };

const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max && /^[A-Za-z0-9_-]+$/.test(v);
const isCount = (v: unknown, from: number, to = Number.MAX_SAFE_INTEGER): v is number => Number.isSafeInteger(v) && (v as number) >= from && (v as number) <= to;

/** The write a request body asks for, or null when it isn't exactly one. */
function parse(kind: string, body: Record<string, unknown> | null): Write | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { n, chunks, place, data, side, record } = body;
  const fields = Object.keys(body).length;
  if (kind === "chunk") return fields === 3 && isCount(n, 1) && isCount(place, 0, CHUNKS_MAX - 1) && isText(data, CHUNK_MAX) ? { kind, n, place, data } : null;
  if (!isText(record, MAX_JSON_BYTES)) return null;
  if (kind === "open") return fields === 1 ? { kind, record } : null;
  if (kind === "ask") return fields === 2 && isCount(n, 1) ? { kind, n, record } : null;
  if (kind === "answer") return fields === 3 && isCount(n, 1) && isCount(chunks, 0, CHUNKS_MAX) ? { kind, n, chunks, record } : null;
  if (kind === "end") return fields === 2 && (side === "new" || side === "old") ? { kind, side, record } : null;
  return null;
}

/** `/api/link/transfer/<id>`: GET `?after=&place=` reads it, and POST to its `/open`, `/ask`,
 *  `/answer`, `/chunk` or `/end` writes. Only for the signed-in person's own transfer. */
export async function linkTransfer(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const m = url.pathname.match(/^\/api\/link\/transfer\/([A-Za-z0-9_-]{22})(?:\/(open|ask|answer|chunk|end))?$/);
  if (!m) return answer({ error: "not_found" }, 404);
  const [, id, kind] = m;
  if (request.method !== (kind ? "POST" : "GET")) return answer({ error: "method_not_allowed" }, 405);
  const person = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], env);
  if (!person) return answer({ error: "unauthorized" }, 401);
  const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName(person.user));
  if (!kind) {
    const after = Number(url.searchParams.get("after") ?? "0");
    const at = url.searchParams.get("place");
    const place = at === null ? null : Number(at);
    if (!isCount(after, 0) || at === "" || (place !== null && !isCount(place, 0, CHUNKS_MAX - 1))) return answer({ error: "bad_query" }, 400);
    return answer(await directory.transferRead(id, after, place), 200);
  }
  // Only writes are counted, as at the mailbox: both Macs read every second or so.
  if (env.LINK_RL && !(await env.LINK_RL.limit({ key: person.user })).success) return answer({ error: "rate_limited" }, 429);
  const read = await jsonWithin<Record<string, unknown>>(request, kind === "chunk" ? CHUNK_REQUEST_MAX : MAX_JSON_BYTES);
  if (read instanceof Response) return read;
  const write = parse(kind, read.body);
  if (!write) return answer({ error: "bad_record" }, 400);
  const put = await directory.transferPut(id, write);
  return answer(put === "taken" ? { ok: true } : { error: put }, STATUS[put]);
}
