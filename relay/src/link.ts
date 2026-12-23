// The pairing mailbox of Link a device (docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md,
// K3 and §6): a person's two Macs, both signed in as them, pass each other the code exchange's few
// frames through it. One per Clerk user, kept in their Directory. It holds at most LINK_FRAMES_MAX
// frames and goes LINK_MS after the first, whatever is left in it. The relay reads nothing in a
// frame: the code the two screens compare is what catches a relay in the middle.

import { verifyToken } from "./clerk";
import { jsonWithin } from "./body";
import type { Env } from "./index";

export const LINK_TABLE = "CREATE TABLE IF NOT EXISTS link_frames (n INTEGER PRIMARY KEY AUTOINCREMENT, side TEXT NOT NULL, frame TEXT NOT NULL, at INTEGER NOT NULL)";
/** The commit, the answer and the reveal, and one more for the side that says how it ended. */
export const LINK_FRAMES_MAX = 4;
export const LINK_MS = 5 * 60 * 1000;
export const LINK_FRAME_MAX = 4096;

export type Side = "new" | "old";
const isSide = (v: unknown): v is Side => v === "new" || v === "old";
const isFrame = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= LINK_FRAME_MAX && /^[A-Za-z0-9_-]+$/.test(v);

/** When the mailbox goes, or null when there is none. One that is due goes now. */
export function linkExpiry(sql: SqlStorage, now: number): number | null {
  const first = sql.exec<{ at: number | null }>("SELECT min(at) AS at FROM link_frames").one().at;
  if (first === null) return null;
  if (now >= first + LINK_MS) {
    sql.exec("DELETE FROM link_frames");
    return null;
  }
  return first + LINK_MS;
}

/** Adds `side`'s frame. The first one opens the mailbox. */
export function linkPut(sql: SqlStorage, side: Side, frame: string, now: number): { n: number; expires: number } | "full" {
  linkExpiry(sql, now);
  if (sql.exec<{ c: number }>("SELECT count(*) AS c FROM link_frames").one().c >= LINK_FRAMES_MAX) return "full";
  const n = sql.exec<{ n: number }>("INSERT INTO link_frames (side, frame, at) VALUES (?, ?, ?) RETURNING n", side, frame, now).one().n;
  return { n, expires: linkExpiry(sql, now)! };
}

/** The other side's frames after `after`. */
export function linkRead(sql: SqlStorage, side: Side, after: number, now: number): { frames: { n: number; frame: string }[]; expires: number | null } {
  const expires = linkExpiry(sql, now);
  const frames = sql
    .exec<{ n: number; frame: string }>("SELECT n, frame FROM link_frames WHERE side != ? AND n > ? ORDER BY n", side, after)
    .toArray();
  return { frames, expires };
}

const answer = (body: unknown, status: number) =>
  new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** `/api/link`: POST `{side, frame}` adds a frame, GET `?side=&after=` reads the other side's, and
 *  DELETE ends the exchange. Only for the signed-in person's own mailbox. */
export async function link(request: Request, env: Env): Promise<Response> {
  const method = request.method;
  if (!["GET", "POST", "DELETE"].includes(method)) return answer({ error: "method_not_allowed" }, 405);
  const person = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], env);
  if (!person) return answer({ error: "unauthorized" }, 401);
  // Only frames are counted: both Macs read every second or so while the person compares codes.
  if (method === "POST" && env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `link:${person.user}` })).success) {
    return answer({ error: "rate_limited" }, 429);
  }
  const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName(person.user));
  if (method === "DELETE") {
    await directory.linkEnd();
    return answer(null, 204);
  }
  if (method === "GET") {
    const url = new URL(request.url);
    const side = url.searchParams.get("side");
    const after = Number(url.searchParams.get("after") ?? "0");
    if (!isSide(side) || !Number.isSafeInteger(after) || after < 0) return answer({ error: "bad_query" }, 400);
    return answer(await directory.linkRead(side, after), 200);
  }
  const read = await jsonWithin<{ side?: unknown; frame?: unknown }>(request);
  if (read instanceof Response) return read;
  const body = read.body;
  if (!body || Object.keys(body).length !== 2 || !isSide(body.side) || !isFrame(body.frame)) return answer({ error: "bad_frame" }, 400);
  const put = await directory.linkPut(body.side, body.frame);
  return put === "full" ? answer({ error: "mailbox_full" }, 409) : answer(put, 201);
}
