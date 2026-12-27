// A room's key rows, epoch announcements and device chains (docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md,
// K2, K5, K6a and §6). The relay keeps them and checks only their size and who may write which row:
// every row and announcement is signed, and the host's app and the devices check the signatures.

/** Each wrap of an epoch key to one device: `(epoch, member, device)` is one row. `host` marks a
 *  row the host wrote, which a member's own write never replaces. */
export const ROOM_KEYS_TABLE = `CREATE TABLE IF NOT EXISTS room_keys (
  epoch INTEGER NOT NULL, member TEXT NOT NULL, device TEXT NOT NULL, wrapped TEXT NOT NULL,
  signer TEXT NOT NULL, signature TEXT NOT NULL, created INTEGER NOT NULL, host INTEGER NOT NULL,
  PRIMARY KEY (epoch, member, device))`;
/** The host's signed announcement of each epoch, kept apart from the 24-hour backlog. */
export const EPOCHS_TABLE = "CREATE TABLE IF NOT EXISTS epochs (epoch INTEGER PRIMARY KEY, announcement TEXT NOT NULL, created INTEGER NOT NULL)";

/** Rows one request may write. */
export const ROWS_PER_WRITE = 100;
/** Rows the host may keep in a room, and rows members may keep there of their own writing: apart,
 *  so members' rows can't use up the room the host needs for a key change. */
export const ROOM_ROWS_MAX = 5000;
export const MEMBERS_ROWS_MAX = 2000;
/** Rows one member may keep of their own writing. */
export const MEMBER_ROWS_MAX = 500;
/** Epochs a room keeps: a key change on each Remove, for a handful of people. */
export const EPOCHS_MAX = 1000;
export const MAX_EPOCH = 2 ** 31 - 1;

const B64 = /^[A-Za-z0-9_-]+$/;
/** A device id: the first 16 bytes of a SHA-256, base64url without padding (K1). */
const DEVICE = /^[A-Za-z0-9_-]{22}$/;
const MEMBER = /^user_\w{1,64}$/;
const SIZES = { wrapped: 1024, signer: 64, signature: 128, announcement: 4096 };

export interface KeyRow {
  epoch: number;
  member: string;
  device: string;
  wrapped: string;
  signer: string;
  signature: string;
}

export interface StoredRow extends KeyRow {
  created: number;
  /** Whether the host wrote it, rather than one of the member's own devices (a K3 hand-over). */
  host: boolean;
}

const b64 = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max && B64.test(v);
export const isEpoch = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_EPOCH;
export const isDevice = (v: unknown): v is string => typeof v === "string" && DEVICE.test(v);
export const isMember = (v: unknown): v is string => typeof v === "string" && MEMBER.test(v);

/** The rows of a write's body, exactly their six fields each, or null if any is malformed. */
export function keyRows(body: unknown): KeyRow[] | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { rows, ...rest } = body as { rows?: unknown };
  if (Object.keys(rest).length || !Array.isArray(rows) || !rows.length || rows.length > ROWS_PER_WRITE) return null;
  const out: KeyRow[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (!r || typeof r !== "object" || Array.isArray(r) || Object.keys(r).length !== 6) return null;
    const { epoch, member, device, wrapped, signer, signature } = r as Record<string, unknown>;
    if (!isEpoch(epoch) || !isMember(member) || !isDevice(device)) return null;
    if (!b64(wrapped, SIZES.wrapped) || !b64(signer, SIZES.signer) || !b64(signature, SIZES.signature)) return null;
    const key = `${epoch}\0${member}\0${device}`;
    if (seen.has(key)) return null;
    seen.add(key);
    out.push({ epoch, member, device, wrapped, signer, signature });
  }
  return out;
}

/** An announcement's body: one base64url string, the signed announcement the host's app made. */
export function announcement(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1) return null;
  const a = (body as { announcement?: unknown }).announcement;
  return b64(a, SIZES.announcement) ? a : null;
}

export type WriteResult = "ok" | "not_member" | "not_yours" | "no_epoch" | "row_held" | "too_many";

/** Writes `rows` as `writer`, all or none. The host writes rows for itself and any admitted member.
 *  Anyone else writes only rows for their own member id and an epoch the host has announced (a hand-
 *  over passes on keys a device already holds), never replaces a row the host wrote or another
 *  member's, and keeps at most MEMBER_ROWS_MAX rows of their own. `admitted` says whether
 *  a member id is the host or an admitted member now: call it with no await between it and here. */
export function writeKeyRows(
  storage: DurableObjectStorage, writer: string, isHost: boolean, rows: KeyRow[], admitted: (member: string) => boolean,
): WriteResult {
  const sql = storage.sql;
  for (const r of rows) {
    if (!isHost && r.member !== writer) return "not_yours";
    if (!admitted(r.member)) return "not_member";
    if (!isHost && !sql.exec("SELECT 1 FROM epochs WHERE epoch = ?", r.epoch).toArray().length) return "no_epoch";
  }
  const now = Date.now();
  try {
    return storage.transactionSync(() => write(sql, writer, isHost, rows, now));
  } catch (e) {
    if (e instanceof Rollback) return e.result;
    throw e;
  }
}

function write(sql: SqlStorage, writer: string, isHost: boolean, rows: KeyRow[], now: number): WriteResult {
  for (const r of rows) {
    const had = sql
      .exec<{ host: number }>("SELECT host FROM room_keys WHERE epoch = ? AND member = ? AND device = ?", r.epoch, r.member, r.device)
      .toArray()[0];
    if (!isHost && had?.host) return rollback("row_held");
    sql.exec(
      `INSERT INTO room_keys (epoch, member, device, wrapped, signer, signature, created, host) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (epoch, member, device) DO UPDATE SET wrapped = excluded.wrapped, signer = excluded.signer,
         signature = excluded.signature, created = excluded.created, host = excluded.host`,
      r.epoch, r.member, r.device, r.wrapped, r.signer, r.signature, now, isHost ? 1 : 0,
    );
  }
  const count = (where: string, ...args: SqlStorageValue[]) => sql.exec<{ n: number }>(`SELECT count(*) AS n FROM room_keys WHERE ${where}`, ...args).one().n;
  if (isHost && count("host = 1") > ROOM_ROWS_MAX) return rollback("too_many");
  if (!isHost && (count("host = 0") > MEMBERS_ROWS_MAX || count("host = 0 AND member = ?", writer) > MEMBER_ROWS_MAX)) return rollback("too_many");
  return "ok";
}

/** Thrown inside a transaction to undo its writes; `writeKeyRows` turns it back into its result. */
class Rollback extends Error {
  constructor(readonly result: WriteResult) {
    super(result);
  }
}
function rollback(result: WriteResult): never {
  throw new Rollback(result);
}

/** The rows of `member`, of one of their devices when `device` is given, oldest epoch first. */
export function readKeyRows(sql: SqlStorage, member: string | undefined, device: string | undefined): StoredRow[] {
  return sql
    .exec<Omit<StoredRow, "host"> & { host: number }>(
      `SELECT epoch, member, device, wrapped, signer, signature, created, host FROM room_keys
       WHERE (?1 IS NULL OR member = ?1) AND (?2 IS NULL OR device = ?2) ORDER BY epoch, member, device`,
      member ?? null, device ?? null,
    )
    .toArray()
    .map((r) => ({ ...r, host: r.host === 1 }));
}

/** Stores the announcement of `epoch`. The same announcement again is fine (a retry); another one for
 *  an epoch already announced is refused, since an epoch's key is fixed once it is announced. */
export function putEpoch(sql: SqlStorage, epoch: number, text: string): "created" | "same" | "taken" | "too_many" {
  const had = sql.exec<{ announcement: string }>("SELECT announcement FROM epochs WHERE epoch = ?", epoch).toArray()[0];
  if (had) return had.announcement === text ? "same" : "taken";
  if (sql.exec<{ n: number }>("SELECT count(*) AS n FROM epochs").one().n >= EPOCHS_MAX) return "too_many";
  sql.exec("INSERT INTO epochs (epoch, announcement, created) VALUES (?, ?, ?)", epoch, text, Date.now());
  return "created";
}

export function readEpochs(sql: SqlStorage): { epoch: number; announcement: string }[] {
  return sql.exec<{ epoch: number; announcement: string }>("SELECT epoch, announcement FROM epochs ORDER BY epoch").toArray();
}

/** A removed member's rows go with them, their device chain's too (§6). */
/** Forgets a member's key rows, and with `chain` "forget" their device chain too. */
export function forgetMemberKeys(sql: SqlStorage, member: string, chain: "keep" | "forget" = "keep") {
  sql.exec("DELETE FROM room_keys WHERE member = ?", member);
  // Only a removal ends a member's chain, with the revocations waiting on it (K7, §6): one who
  // left and comes back keeps theirs.
  if (chain === "keep") return;
  sql.exec("DELETE FROM device_chain WHERE member = ?", member);
  sql.exec("DELETE FROM chain_revocations WHERE member = ?", member);
  sql.exec("DELETE FROM chain_domains WHERE member = ?", member);
}

/** Each member's devices (K2): one signed statement per device, such as the one a member's old Mac
 *  signs adding a new one (K3), kept until the host countersigns it. `revoked` caches the
 *  revocation the host confirmed, which devices check for themselves; `host` marks a row the host
 *  wrote. A revocation a member posts (K9) waits in `chain_revocations` instead, a few per device,
 *  so junk never overwrites a real one, until the host confirms one (writing it in `revoked`)
 *  or declines it by name. The relay can't check their signatures, so a Mac of the member's that
 *  fills a device's PENDING_MAX slots with junk keeps further ones out until the host declines
 *  those; the host can always revoke a device itself. */
export const DEVICE_CHAIN_TABLE = `CREATE TABLE IF NOT EXISTS device_chain (
  member TEXT NOT NULL, device TEXT NOT NULL, statement TEXT NOT NULL, signature TEXT NOT NULL,
  signer TEXT NOT NULL, revoked TEXT, created INTEGER NOT NULL, host INTEGER NOT NULL,
  PRIMARY KEY (member, device));
CREATE TABLE IF NOT EXISTS chain_revocations (
  member TEXT NOT NULL, device TEXT NOT NULL, revoked TEXT NOT NULL, created INTEGER NOT NULL,
  PRIMARY KEY (member, device, revoked));
CREATE TABLE IF NOT EXISTS chain_domains (member TEXT PRIMARY KEY, domain TEXT NOT NULL)`;
/** Revocations waiting for the host on one device. */
export const PENDING_MAX = 4;
/** Whether the room holds a device chain of `member`'s, in the room or gone from it. */
export const hasChain = (sql: SqlStorage, member: string) =>
  sql.exec("SELECT 1 FROM device_chain WHERE member = ? LIMIT 1", member).toArray().length > 0;

/** Before a member goes whose chain stays: keeps the domain that let them in with it, or that none did. */
export function noteChainDomain(sql: SqlStorage, member: string) {
  sql.exec("DELETE FROM chain_domains WHERE member = ?", member);
  if (hasChain(sql, member)) sql.exec("INSERT INTO chain_domains (member, domain) SELECT id, domain FROM members WHERE id = ? AND domain IS NOT NULL", member);
}

/** A domain's removal ends the chains kept for those it let in who are gone. One who came back stays
 *  as they came. */
export function forgetDomainChains(sql: SqlStorage, domain: string) {
  const gone = sql.exec<{ member: string }>("SELECT member FROM chain_domains WHERE domain = ? AND member NOT IN (SELECT id FROM members)", domain).toArray();
  for (const { member } of gone) forgetMemberKeys(sql, member, "forget");
}

/** Devices one member's chain may hold, and every chain in a room together. */
export const CHAIN_MEMBER_MAX = 50;
export const CHAIN_ROOM_MAX = 2000;
const CHAIN_SIZES = { statement: 4096, signer: 64, signature: 128, revoked: 4096 };

export type ChainRow = {
  member: string;
  device: string;
  statement: string;
  signature: string;
  signer: string;
  revoked: string | null;
};

/** The rows of a chain write's body, exactly their six fields each, or null if any is malformed. */
export function chainRows(body: unknown): ChainRow[] | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { rows, ...rest } = body as { rows?: unknown };
  if (Object.keys(rest).length || !Array.isArray(rows) || !rows.length || rows.length > ROWS_PER_WRITE) return null;
  const out: ChainRow[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (!r || typeof r !== "object" || Array.isArray(r) || Object.keys(r).length !== 6) return null;
    const { member, device, statement, signature, signer, revoked } = r as Record<string, unknown>;
    if (!isMember(member) || !isDevice(device)) return null;
    if (!b64(statement, CHAIN_SIZES.statement) || !b64(signature, CHAIN_SIZES.signature) || !b64(signer, CHAIN_SIZES.signer)) return null;
    if (revoked !== null && !b64(revoked, CHAIN_SIZES.revoked)) return null;
    if (seen.has(`${member}\0${device}`)) return null;
    seen.add(`${member}\0${device}`);
    out.push({ member, device, statement, signature, signer, revoked });
  }
  return out;
}

export type ChainResult = "ok" | "not_member" | "not_yours" | "no_device" | "row_held" | "revoked" | "too_many";

/** Writes chain `rows` as `writer`, all or none. The host writes any admitted member's rows; one with
 *  `revoked` set confirms that revocation, which no longer waits. Anyone else writes only for their own member
 *  id: a row with `revoked` set posts that revocation for the host (to a device that has a row);
 *  one without writes their own statement, never over a row the host wrote or revoked. Writing a
 *  row again as it is changes nothing. Member and host rows count against limits of their own,
 *  and only the chains of people still in the room count, so neither keeps out the other.
 *  `admitted` as in `writeKeyRows`: no await between it and here. */
export function writeChainRows(
  storage: DurableObjectStorage, writer: string, isHost: boolean, rows: ChainRow[], admitted: (member: string) => boolean,
): ChainResult {
  // The host may also confirm a revocation on the kept chain of someone who left.
  const away = (r: ChainRow) => isHost && r.revoked !== null && !admitted(r.member);
  for (const r of rows) {
    if (!isHost && r.member !== writer) return "not_yours";
    if (!admitted(r.member) && !away(r)) return "not_member";
  }
  const sql = storage.sql;
  const now = Date.now();
  let added = false;
  try {
    return storage.transactionSync(() => {
      for (const r of rows) {
        const had = sql
          .exec<ChainRow & { host: number }>("SELECT * FROM device_chain WHERE member = ? AND device = ?", r.member, r.device)
          .toArray()[0];
        if (away(r) && !had) throw new ChainRollback("not_member");
        if (isHost) {
          sql.exec("DELETE FROM chain_revocations WHERE member = ? AND device = ? AND revoked = ?", r.member, r.device, r.revoked);
        } else if (r.revoked) {
          if (!had) throw new ChainRollback("no_device");
          if (had.revoked === r.revoked) continue;
          sql.exec("INSERT OR IGNORE INTO chain_revocations VALUES (?, ?, ?, ?)", r.member, r.device, r.revoked, now);
          const waiting = sql.exec<{ n: number }>("SELECT count(*) AS n FROM chain_revocations WHERE member = ? AND device = ?", r.member, r.device).one().n;
          if (waiting > PENDING_MAX) throw new ChainRollback("too_many");
          continue;
        } else {
          const same = had && r.statement === had.statement && r.signature === had.signature && r.signer === had.signer && !had.revoked;
          if (same) continue;
          if (had?.revoked) throw new ChainRollback("revoked");
          if (had?.host) throw new ChainRollback("row_held");
        }
        // A row new to the writer's count: a new one, or the host countersigning a member's.
        added ||= !had || (isHost && !had.host && !r.revoked);
        sql.exec(
          `INSERT INTO device_chain (member, device, statement, signature, signer, revoked, created, host) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (member, device) DO UPDATE SET statement = excluded.statement, signature = excluded.signature,
             signer = excluded.signer, revoked = excluded.revoked, created = excluded.created, host = excluded.host`,
          r.member, r.device, r.statement, r.signature, r.signer, r.revoked, now, isHost ? 1 : 0,
        );
      }
      // Only a write that adds a row to its count is held to the limits, so a room past one (when
      // people who left, whose chains it kept, come back) still takes revocations and changes to
      // rows it holds.
      if (!added) return "ok";
      const mine = isHost ? 1 : 0;
      const count = (where: string, ...args: SqlStorageValue[]) =>
        sql.exec<{ n: number }>(`SELECT count(*) AS n FROM device_chain WHERE host = ? ${where}`, mine, ...args).one().n;
      if (count("AND member IN (SELECT id FROM members)") > CHAIN_ROOM_MAX) throw new ChainRollback("too_many");
      for (const member of new Set(rows.map((r) => r.member))) {
        if (count("AND member = ?", member) > CHAIN_MEMBER_MAX) throw new ChainRollback("too_many");
      }
      return "ok";
    });
  } catch (e) {
    if (e instanceof ChainRollback) return e.result;
    throw e;
  }
}

/** The host declines a waiting revocation, named as it was posted. False when none waits so. */
export function declineRevocation(sql: SqlStorage, body: unknown): boolean | null {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 3) return null;
  const { member, device, revoked } = body as Record<string, unknown>;
  if (!isMember(member) || !isDevice(device) || !b64(revoked, CHAIN_SIZES.revoked)) return null;
  return sql.exec("DELETE FROM chain_revocations WHERE member = ? AND device = ? AND revoked = ?", member, device, revoked).rowsWritten > 0;
}

class ChainRollback extends Error {
  constructor(readonly result: ChainResult) {
    super(result);
  }
}

/** The chain rows of `member`, or of every member when it isn't given, by member then device. */
export function readChainRows(sql: SqlStorage, member: string | undefined): (ChainRow & { created: number; host: boolean; pending: string[] })[] {
  return sql
    .exec<ChainRow & { created: number; host: number; pending: string }>(
      `SELECT member, device, statement, signature, signer, revoked, created, host,
         (SELECT json_group_array(revoked) FROM (SELECT p.revoked FROM chain_revocations p
           WHERE p.member = d.member AND p.device = d.device ORDER BY p.created, p.revoked)) AS pending
       FROM device_chain d WHERE ?1 IS NULL OR member = ?1 ORDER BY member, device`,
      member ?? null,
    )
    .toArray()
    .map((r) => ({ ...r, host: r.host === 1, pending: JSON.parse(r.pending) as string[] }));
}
