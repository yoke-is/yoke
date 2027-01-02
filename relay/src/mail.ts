import { DurableObject } from "cloudflare:workers";
import { LINK_TABLE, type Side, linkExpiry, linkPut, linkRead } from "./link";
import { type Put, type Read, TRANSFER_TABLES, transferExpiry, transferPut, transferRead, type Write } from "./linkTransfer";
import { verifyToken, type ClerkEnv } from "./clerk";
import { AUTH_TIMEOUT_MS, cleanName } from "./room";
import { jsonWithin, pastSignIn } from "./body";
import { type FairUseLimit, type FairUseLimits } from "./fairUse";
import { VIDEO_OPS, VIDEO_QUOTA, VIDEOS_MAX, type VideoOp } from "./videoLinks";
import { ROOM_QUOTA } from "./quota";

/** Unacked mail waits this long for its Mac, then the sender is told it expired. */
export const MAIL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAILBOX_MAX = 500;
/** Unacked mail one sending Mac may have in one mailbox. */
export const SENDER_MAX = 100;
export const MAIL_BODY_MAX = 64 * 1024;
export const SEND_PER_MIN = 30;
export const SEND_PER_DAY = 1000;
export const ENROLL_PER_DAY = 10;
export const MACS_MAX = 20;
export const GRANT_DAYS_MAX = 365;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A try at deleting an account keeps projects from being handed to it for this long, unless called off sooner. */
export const DELETION_MS = 60 * 60 * 1000;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const MAC = /^[0-9a-f]{32}$/;

export interface MailEnv extends ClerkEnv {
  DIRECTORY: DurableObjectNamespace<Directory>;
  MAILBOX: DurableObjectNamespace<Mailbox>;
  AUTH_TIMEOUT_MS?: string;
}

export type MacRecord = {
  id: string;
  name: string;
  sign_pub: string;
  box_pub: string;
  created: number;
  revoked: number | null;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const error = (code: string, status: number) => json({ error: code }, status);

function unb64(s: string): Uint8Array {
  const t = s.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(t + "=".repeat((4 - (t.length % 4)) % 4)), (c) => c.charCodeAt(0));
}

/** A 32-byte key as unpadded base64url. */
const isKey = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_-]{43}$/.test(s);

/** What a Mac signs to enroll: its owner and both public keys. */
export const enrollMessage = (owner: string, signPub: string, boxPub: string) => `yoke-mac-v1\0${owner}\0${signPub}\0${boxPub}`;
/** What a Mac signs to open its mailbox: the relay's one-time nonce for that socket. */
export const authMessage = (mac: string, nonce: string) => `yoke-mail-auth-v1\0${mac}\0${nonce}`;

export async function verifySig(signPub: string, sig: unknown, message: string): Promise<boolean> {
  if (typeof sig !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(sig)) return false;
  try {
    const key = await crypto.subtle.importKey("raw", unb64(signPub), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, unb64(sig), new TextEncoder().encode(message));
  } catch {
    return false;
  }
}

/** A Mac's id: the first 16 bytes of SHA-256 over its raw signing key, in hex. */
export async function macId(signPub: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", unb64(signPub)));
  return [...d.slice(0, 16)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** One per owner (a Clerk user): the Macs they enrolled and the other owners they let mail them. */
export class Directory extends DurableObject<MailEnv> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: MailEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS macs (id TEXT PRIMARY KEY, name TEXT NOT NULL, sign_pub TEXT NOT NULL UNIQUE, box_pub TEXT NOT NULL, created INTEGER NOT NULL, revoked INTEGER);
      CREATE TABLE IF NOT EXISTS grants (grantee TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, org TEXT NOT NULL, kind TEXT NOT NULL, created INTEGER NOT NULL, offer TEXT);
      CREATE TABLE IF NOT EXISTS deletions (id TEXT PRIMARY KEY, until INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS invite_emails (at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS videos (room TEXT NOT NULL, id TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY (room, id));
      CREATE TABLE IF NOT EXISTS video_ops (op TEXT PRIMARY KEY, day TEXT NOT NULL, n INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS listed (room TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS left_rooms (room TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS room_use (room TEXT PRIMARY KEY, month TEXT NOT NULL, ms INTEGER NOT NULL, bytes INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS fair_use_notes (over TEXT PRIMARY KEY, month TEXT NOT NULL);
    `);
    this.sql.exec(LINK_TABLE);
    // Runs on every wake, so the column is asked of the table itself, which reads no row.
    try {
      this.sql.exec("SELECT offer FROM rooms LIMIT 0");
    } catch (e) {
      if (!(e instanceof Error && /no such column/i.test(e.message))) throw e;
      this.sql.exec("ALTER TABLE rooms ADD COLUMN offer TEXT");
    }
    // An early room didn't know its id, so its notes lead nowhere.
    this.sql.exec("DELETE FROM listed WHERE room IS NULL");
    this.sql.exec("DELETE FROM left_rooms WHERE room IS NULL");
    this.sql.exec(TRANSFER_TABLES);
  }

  /** The pairing mailbox of Link a device (`link.ts`), with an alarm to delete it when it lapses. */
  async linkPut(side: Side, frame: string): Promise<{ n: number; expires: number } | "full"> {
    const put = linkPut(this.sql, side, frame, Date.now());
    await this.alarm();
    return put;
  }

  async linkRead(side: Side, after: number): Promise<{ frames: { n: number; frame: string }[]; expires: number | null }> {
    return linkRead(this.sql, side, after, Date.now());
  }

  async linkEnd(): Promise<void> {
    this.sql.exec("DELETE FROM link_frames");
  }

  /** The hand-over transfer of Link a device (`linkTransfer.ts`). */
  async transferPut(id: string, write: Write): Promise<Put> {
    const put = transferPut(this.sql, id, write, Date.now());
    // Only these two start a clock.
    if (write.kind === "open" || write.kind === "end") await this.alarm();
    return put;
  }

  async transferRead(id: string, after: number, place: number | null): Promise<Read> {
    return transferRead(this.sql, id, after, place, Date.now());
  }

  /** Deletes what is due of the mailbox and the transfer, and comes back for whichever goes next. */
  async alarm(): Promise<void> {
    const now = Date.now();
    const next = [linkExpiry(this.sql, now), transferExpiry(this.sql, now)].filter((at) => at !== null);
    if (next.length) await this.ctx.storage.setAlarm(Math.min(...next));
  }

  /** Count one invite email this person sends at `now`, unless they already sent `perDay` in
   *  the last day. Only the time is kept. */
  async countInviteEmail(now: number, perDay: number): Promise<boolean> {
    this.sql.exec("DELETE FROM invite_emails WHERE at <= ?", now - DAY_MS);
    if (this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM invite_emails").one().n >= perDay) return false;
    this.sql.exec("INSERT INTO invite_emails (at) VALUES (?)", now);
    return true;
  }

  async enroll(owner: string, mac: Omit<MacRecord, "created" | "revoked">): Promise<{ id: string } | { error: string; status: number }> {
    const prior = this.sql.exec<MacRecord>("SELECT * FROM macs WHERE id = ?", mac.id).toArray()[0];
    if (prior) return prior.revoked ? { error: "mac_revoked", status: 409 } : { id: prior.id };
    const now = Date.now();
    const recent = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM macs WHERE created > ?", now - DAY_MS).one().n;
    if (recent >= ENROLL_PER_DAY) return { error: "rate_limited", status: 429 };
    const active = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM macs WHERE revoked IS NULL").one().n;
    if (active >= MACS_MAX) return { error: "too_many_macs", status: 409 };
    const box = this.env.MAILBOX.get(this.env.MAILBOX.idFromName(mac.id));
    if (!(await box.init(owner, mac.id, mac.sign_pub))) return { error: "conflict", status: 409 };
    this.sql.exec(
      "INSERT INTO macs (id, name, sign_pub, box_pub, created) VALUES (?, ?, ?, ?, ?)",
      mac.id, mac.name, mac.sign_pub, mac.box_pub, now,
    );
    return { id: mac.id };
  }

  async list(): Promise<MacRecord[]> {
    return this.sql.exec<MacRecord>("SELECT * FROM macs ORDER BY created, id").toArray();
  }

  async mac(id: string): Promise<MacRecord | null> {
    return this.sql.exec<MacRecord>("SELECT * FROM macs WHERE id = ? AND revoked IS NULL", id).toArray()[0] ?? null;
  }

  /** Marks the Mac revoked for good (its key can't enroll again) and wipes its mailbox. */
  async revoke(id: string): Promise<boolean> {
    const n = this.sql.exec("UPDATE macs SET revoked = ? WHERE id = ? AND revoked IS NULL", Date.now(), id).rowsWritten;
    if (n) await this.env.MAILBOX.get(this.env.MAILBOX.idFromName(id)).wipe();
    return n > 0;
  }

  async grant(grantee: string, expires: number): Promise<void> {
    this.sql.exec("INSERT INTO grants (grantee, expires) VALUES (?1, ?2) ON CONFLICT (grantee) DO UPDATE SET expires = ?2", grantee, expires);
  }

  async ungrant(grantee: string): Promise<boolean> {
    return this.sql.exec("DELETE FROM grants WHERE grantee = ?", grantee).rowsWritten > 0;
  }

  async grants(): Promise<{ grantee: string; expires: number }[]> {
    return this.sql.exec<{ grantee: string; expires: number }>("SELECT grantee, expires FROM grants WHERE expires > ? ORDER BY grantee", Date.now()).toArray();
  }

  async granted(grantee: string): Promise<boolean> {
    return this.sql.exec("SELECT 1 FROM grants WHERE grantee = ? AND expires > ?", grantee, Date.now()).toArray().length > 0;
  }

  /** Records a room this person is about to create. False, recording nothing, when it is a project
   * room and they already own `max` of those; control rooms never count. One object per person runs
   * one call at a time, so two creations at once can't both take the last slot. */
  async claimRoom(room: string, org: string, kind: string, max: number): Promise<boolean> {
    if (kind === "project" && this.projects() >= max) return false;
    this.sql.exec("INSERT INTO rooms (id, org, kind, created) VALUES (?, ?, ?, ?)", room, org, kind, Date.now());
    return true;
  }

  /** How many projects count against this person's quota, places held by `claimOwned` included. */
  private projects(): number {
    return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM rooms WHERE kind = 'project'").one().n;
  }

  /** Holds a place for a project this person is about to be made the Owner of by `offer`. It isn't theirs
   *  until `placeOwned`, so `rooms` leaves it out. `going` once they started deleting their account: the
   *  project would be erased with it, and they were never shown that. */
  async claimOwned(room: string, org: string, offer: string): Promise<"claimed" | "full" | "going"> {
    if (await this.accountDeleted() || this.sql.exec("SELECT 1 FROM deletions WHERE until > ? LIMIT 1", Date.now()).toArray().length) return "going";
    if (!this.sql.exec("SELECT 1 FROM rooms WHERE id = ?", room).toArray().length && this.projects() >= ROOM_QUOTA) return "full";
    this.sql.exec(
      "INSERT INTO rooms (id, org, kind, created, offer) VALUES (?1, ?2, 'project', ?3, ?4) ON CONFLICT (id) DO UPDATE SET org = ?2, offer = ?4 WHERE offer IS NOT NULL",
      room, org, Date.now(), offer,
    );
    return "claimed";
  }

  /** The project is this person's now: listed as one they own, and no longer as one they joined. False,
   *  listing nothing, once they deleted their account. */
  async placeOwned(room: string, org: string): Promise<boolean> {
    if (await this.accountDeleted()) return false;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO rooms (id, org, kind, created) VALUES (?1, ?2, 'project', ?3) ON CONFLICT (id) DO UPDATE SET org = ?2, offer = NULL", room, org, Date.now());
      this.sql.exec("DELETE FROM listed WHERE room = ?", room);
      this.sql.exec("DELETE FROM left_rooms WHERE room = ?", room);
    });
    return true;
  }

  /** Gives back the place held for `offer`. Never one that is theirs by now, or held for another offer. */
  async dropClaim(room: string, offer: string): Promise<void> {
    this.sql.exec("DELETE FROM rooms WHERE id = ? AND offer = ?", room, offer);
  }

  /** Starts one try at deleting this person's account, which `claimOwned` refuses during. Answers the
   *  places held before it. Two tries can run at once, so each has a mark of its own: calling one off
   *  must not let a project in under the other. */
  async beginDelete(): Promise<{ attempt: string; pending: { room: string; offer: string }[] }> {
    const attempt = crypto.randomUUID(), now = Date.now();
    this.sql.exec("DELETE FROM deletions WHERE until <= ?", now);
    this.sql.exec("INSERT INTO deletions (id, until) VALUES (?, ?)", attempt, now + DELETION_MS);
    return { attempt, pending: this.sql.exec<{ room: string; offer: string }>("SELECT id AS room, offer FROM rooms WHERE offer IS NOT NULL").toArray() };
  }

  /** Calls off a try that deleted nothing. */
  async cancelDelete(attempt: string): Promise<void> {
    this.sql.exec("DELETE FROM deletions WHERE id = ?", attempt);
  }

  /** Lists a room of this person's that was made before rooms were listed here. Nothing once they
   * deleted their account: a room's listing can still be on its way when the deletion lands. */
  async noteRoom(room: string, org: string): Promise<void> {
    if (await this.accountDeleted()) return;
    this.sql.exec("INSERT OR IGNORE INTO rooms (id, org, kind, created) VALUES (?, ?, 'project', ?)", room, org, Date.now());
  }

  /** Set when this person deletes their account. Their rooms check it before serving or taking a
   * shared item, so it holds in rooms this directory doesn't list. False, setting nothing, while a
   * room that may hold something of theirs is still listed (`notedRooms`). */
  async tryMarkDeleted(): Promise<boolean> {
    if (this.sql.exec("SELECT 1 FROM listed UNION ALL SELECT 1 FROM left_rooms LIMIT 1").toArray().length) return false;
    await this.ctx.storage.put("account_deleted", true);
    this.sql.exec("DELETE FROM room_use");
    this.sql.exec("DELETE FROM fair_use_notes");
    return true;
  }

  /** `tryMarkDeleted` for the Worker from before it, which can still run as a deploy rolls out and goes on
   *  to delete the Clerk user unless this throws. */
  async markDeleted(): Promise<void> {
    if (!await this.tryMarkDeleted()) throw new Error("a room may still hold something of theirs");
  }

  async accountDeleted(): Promise<boolean> {
    return (await this.ctx.storage.get("account_deleted")) === true;
  }

  async releaseRoom(room: string): Promise<void> {
    this.sql.exec("DELETE FROM rooms WHERE id = ?", room);
    // What it held is gone; the hours it was awake this month still count.
    this.sql.exec("UPDATE room_use SET bytes = 0 WHERE room = ?", room);
  }

  /** Takes one room's awake time in `month` so far and the bytes it holds, and answers what all of
   *  this person's rooms come to, with each limit they are now past that this month has no note for:
   *  one note a month per limit. Those count as noted from here, so two rooms asking at once can't both send one. */
  async roomUse(room: string, month: string, ms: number, bytes: number, limits: FairUseLimits): Promise<{ over: FairUseLimit[]; ms: number; bytes: number }> {
    if (await this.accountDeleted() || !this.sql.exec("SELECT 1 FROM rooms WHERE id = ?", room).toArray().length) return { over: [], ms: 0, bytes: 0 };
    this.sql.exec("DELETE FROM room_use WHERE month < ? AND bytes = 0", month);
    this.sql.exec("INSERT INTO room_use (room, month, ms, bytes) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (room) DO UPDATE SET month = ?2, ms = ?3, bytes = ?4", room, month, ms, bytes);
    // A room that slept all month still holds what it did.
    const used = this.sql.exec<{ ms: number; bytes: number }>(
      `SELECT coalesce(sum(CASE WHEN month = ? THEN ms END), 0) AS ms,
         coalesce(sum(bytes), 0) + (SELECT coalesce(sum(bytes), 0) FROM videos) AS bytes FROM room_use`, month,
    ).one();
    const past: Record<FairUseLimit, boolean> = { hours: used.ms > limits.hours * 3_600_000, storage: used.bytes > limits.bytes };
    const over = (["hours", "storage"] as const).filter((l) => past[l] && this.sql.exec(
      "INSERT INTO fair_use_notes (over, month) VALUES (?1, ?2) ON CONFLICT (over) DO UPDATE SET month = ?2 WHERE month <> ?2", l, month,
    ).rowsWritten > 0);
    return { over, ...used };
  }

  /** The note about `over` certainly wasn't sent, so a later report tries again. */
  async fairUseUnsent(over: FairUseLimit[]): Promise<void> {
    for (const l of over) this.sql.exec("DELETE FROM fair_use_notes WHERE over = ?", l);
  }

  /** Counts a video link of this person's against what they may have hosted, in all their rooms.
   *  Counts nothing when it doesn't fit (`full`, as for a deleted account) or their day is used up. */
  async claimVideo(room: string, id: string, bytes: number): Promise<"claimed" | "full" | "day"> {
    if (await this.accountDeleted()) return "full";
    const { n, held } = this.sql.exec<{ n: number; held: number }>("SELECT count(*) AS n, coalesce(sum(bytes), 0) AS held FROM videos").one();
    if (n >= VIDEOS_MAX || held + bytes > VIDEO_QUOTA) return "full";
    if (!this.countVideoOp("write")) return "day";
    this.sql.exec("INSERT INTO videos (room, id, bytes) VALUES (?, ?, ?)", room, id, bytes);
    return "claimed";
  }

  /** Counts one more `op` this person's video links ask of the bucket today (UTC), unless they
   *  already asked as many as a day allows. Only today's numbers are kept. */
  countVideoOp(op: VideoOp): boolean {
    const day = new Date().toISOString().slice(0, 10);
    return this.sql.exec(
      `INSERT INTO video_ops (op, day, n) VALUES (?1, ?2, 1)
       ON CONFLICT (op) DO UPDATE SET n = iif(day = ?2, n + 1, 1), day = ?2 WHERE day <> ?2 OR n < ?3`,
      op, day, VIDEO_OPS[op],
    ).rowsWritten > 0;
  }

  /** The rooms holding a video of this person's, by their object's id. */
  async videoRooms(): Promise<string[]> {
    return this.sql.exec<{ room: string }>("SELECT DISTINCT room FROM videos").toArray().map((r) => r.room);
  }

  async releaseVideo(room: string, id: string): Promise<void> {
    this.sql.exec("DELETE FROM videos WHERE room = ? AND id = ?", room, id);
  }

  /** Notes a project to ask when listing: one this person joined or, in an invited address's object
   *  (`invitedAt`), one that address is invited to. It grants nothing: the room says who is let in.
   *  False, noting nothing, once they deleted their account. Nothing for a room on older code that
   *  doesn't know its own id, as a deploy rolls out: no deletion could reach it by that note. */
  async noteProject(room: string | undefined): Promise<boolean> {
    if (!room) return true;
    if (await this.accountDeleted()) return false;
    this.sql.exec("INSERT INTO listed (room, at) VALUES (?1, ?2) ON CONFLICT (room) DO UPDATE SET at = max(at + 1, ?2)", room, Date.now());
    return true;
  }

  /** Drops a project whose room said no, unless it was noted again since it was read. */
  async dropProject(room: string, at: number): Promise<void> {
    this.sql.exec("DELETE FROM listed WHERE room = ? AND at = ?", room, at);
  }

  /** Drops a project as `dropProject` does, and remembers its room: this person is out of it, and it
   *  still holds something of theirs, which deleting their account must reach (`notedRooms`). */
  async leaveProject(room: string, at: number): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      if (this.sql.exec("DELETE FROM listed WHERE room = ? AND at = ?", room, at).rowsWritten) this.noteLeft(room);
    });
  }

  /** Remembers a room that holds this person's request to join, which deleting their account must reach
   *  (`notedRooms`); it isn't one of their projects. False once they deleted their account. */
  async noteAsked(room: string): Promise<boolean> {
    if (await this.accountDeleted()) return false;
    this.noteLeft(room);
    return true;
  }

  /** At a new rowid each time, so a deletion that read an earlier note leaves this one (`clearedRoom`).
   *  From the clock, as SQLite gives the last row's id again once that row is deleted. */
  private noteLeft(room: string) {
    const { id } = this.sql.exec<{ id: number }>("SELECT max(coalesce(max(rowid), 0) + 1, ?) AS id FROM left_rooms", Date.now()).one();
    this.sql.exec("INSERT INTO left_rooms (rowid, room) VALUES (?1, ?2) ON CONFLICT (room) DO UPDATE SET rowid = ?1", id, room);
  }

  /** Drops a project whatever its note says, as a room does when the invite it noted has ended. */
  async forgetProject(room: string): Promise<void> {
    this.sql.exec("DELETE FROM listed WHERE room = ?", room);
    this.sql.exec("DELETE FROM left_rooms WHERE room = ?", room);
  }

  async notedProjects(): Promise<{ room: string; at: number }[]> {
    return this.sql.exec<{ room: string; at: number }>("SELECT room, at FROM listed ORDER BY at, rowid").toArray();
  }

  /** Every room that may hold something of this person's: those listed, those they are out of that
   *  still do, and those they asked to join. Once each, with its two notes for `clearedRoom`. */
  async notedRooms(): Promise<{ room: string; at: number | null; left: number | null }[]> {
    return this.sql.exec<{ room: string; at: number | null; left: number | null }>(
      "SELECT room, max(at) AS at, max(left_id) AS left FROM (SELECT room, at, NULL AS left_id, rowid AS n FROM listed UNION ALL SELECT room, NULL, rowid, rowid FROM left_rooms) GROUP BY room ORDER BY max(at) IS NULL, max(at), min(n)",
    ).toArray();
  }

  /** `notedRooms` by id alone, as the Worker from before it reads them while a deploy rolls out. */
  async joinedRooms(): Promise<string[]> {
    return (await this.notedRooms()).map(({ room }) => room);
  }

  /** Drops the notes `notedRooms` read of a room that holds nothing of this person's any more. One
   *  made since stays: the room may hold something of theirs again. */
  async clearedRoom(room: string, at: number | null, left: number | null): Promise<void> {
    this.sql.exec("DELETE FROM listed WHERE room = ? AND at = ?", room, at);
    this.sql.exec("DELETE FROM left_rooms WHERE room = ? AND rowid = ?", room, left);
  }

  /** The rooms this person owns, without the places held by `claimOwned`. */
  async rooms(): Promise<{ room: string; org: string; kind: string; created: number }[]> {
    return this.sql.exec<{ room: string; org: string; kind: string; created: number }>("SELECT id AS room, org, kind, created FROM rooms WHERE offer IS NULL ORDER BY created, rowid").toArray();
  }
}

interface Attachment {
  deadline: number;
  nonce: string;
  exp?: number;
}

type Delivery = "sent" | "no_mac" | "not_allowed" | "mailbox_full" | "sender_full";

/** A row as the Mac receives it: mail from another Mac, or the relay's own `expired` notice. */
type Row = {
  seq: number;
  type: "mail" | "expired";
  id: string;
  peer: string;
  owner: string;
  ts: number;
  body: string | null;
}

/**
 * One per Mac: mail sealed to that Mac waits here until the Mac acks it, at most MAIL_MS. The relay
 * sees which Mac sent it, its owner, its id and size; the body is ciphertext it can't open.
 */
export class Mailbox extends DurableObject<MailEnv> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: MailEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }

  // A probe for a Mac that was never enrolled must not create storage. A removed Mac has no owner.
  // Asking the table itself, not sqlite_master, reads one row instead of the whole schema.
  private meta(k: string): string | undefined {
    try {
      return this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v;
    } catch (e) {
      if (e instanceof Error && /no such table/i.test(e.message)) return undefined;
      throw e;
    }
  }

  async init(owner: string, mac: string, signPub: string): Promise<boolean> {
    // Removed for good: its key can't come back, under this owner or another.
    if (this.meta("revoked")) return false;
    const prior = this.meta("owner");
    if (prior) return prior === owner;
    this.sql.exec(`
      CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE mail (seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, id TEXT NOT NULL, peer TEXT NOT NULL, owner TEXT NOT NULL,
        ts INTEGER NOT NULL, body TEXT, acked INTEGER NOT NULL DEFAULT 0, UNIQUE (type, peer, id));
      CREATE TABLE sent (ts INTEGER NOT NULL);
    `);
    for (const [k, v] of [["owner", owner], ["mac", mac], ["sign_pub", signPub]]) this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?)", k, v);
    return true;
  }

  async owner(): Promise<string | null> {
    return this.meta("owner") ?? null;
  }

  /** Revocation: every socket closes with 4003 and every row is gone; only the mark that it was removed stays. */
  async wipe(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      ws.serializeAttachment({ deadline: 0, nonce: "" } satisfies Attachment);
      ws.close(4003, "revoked");
    }
    await this.ctx.storage.deleteAlarm();
    if (!this.meta("owner")) return;
    this.sql.exec("DROP TABLE mail; DROP TABLE sent; DELETE FROM meta");
    this.sql.exec("INSERT INTO meta (k, v) VALUES ('revoked', ?)", String(Date.now()));
  }

  /** Stores mail from `peer` (a Mac of `owner`), unless refused, and passes it to this Mac if it is connected. */
  async deliver(peer: string, owner: string, id: string, body: string): Promise<Delivery> {
    const mine = this.meta("owner");
    if (!mine) return "no_mac";
    if (owner !== mine && !(await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName(mine)).granted(owner))) return "not_allowed";
    // A resend of mail already here, acked or not, is taken and not stored again.
    if (this.sql.exec("SELECT 1 FROM mail WHERE type = 'mail' AND peer = ? AND id = ?", peer, id).toArray().length) return "sent";
    const count = (extra = "", ...args: string[]) =>
      this.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM mail WHERE acked = 0 ${extra}`, ...args).one().n;
    if (count() >= MAILBOX_MAX) return "mailbox_full";
    if (count("AND peer = ?", peer) >= SENDER_MAX) return "sender_full";
    await this.store("mail", id, peer, owner, body);
    return "sent";
  }

  /** Tells this Mac that mail `id` it sent to `to` expired unread. */
  async expired(id: string, to: string): Promise<void> {
    if (this.meta("owner")) await this.store("expired", id, to, "relay", null);
  }

  private async store(type: Row["type"], id: string, peer: string, owner: string, body: string | null) {
    const row = this.sql
      .exec<Row>(
        "INSERT INTO mail (type, id, peer, owner, ts, body) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING seq, type, id, peer, owner, ts, body",
        type, id, peer, owner, Date.now(), body,
      )
      .toArray()[0];
    if (!row) return;
    const text = frame(row);
    for (const ws of this.ctx.getWebSockets()) if ((ws.deserializeAttachment() as Attachment).exp) post(ws, text);
    await this.schedule();
  }

  async fetch(request: Request): Promise<Response> {
    const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (!this.meta("owner")) {
      // A Mac that was away when it was removed reconnects here: close its socket the way the
      // removal closed open ones, so it stops retrying. Nothing is stored for the socket.
      if (upgrade && this.meta("revoked")) {
        const [client, server] = Object.values(new WebSocketPair());
        server.accept();
        server.close(4003, "revoked");
        return new Response(null, { status: 101, webSocket: client });
      }
      return error("no_mac", 404);
    }
    if (!upgrade) return error("upgrade_required", 426);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const nonce = crypto.randomUUID();
    server.serializeAttachment({ deadline: Date.now() + (Number(this.env.AUTH_TIMEOUT_MS) || AUTH_TIMEOUT_MS), nonce } satisfies Attachment);
    post(server, JSON.stringify({ v: 1, type: "challenge", nonce }));
    await this.schedule();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (ws.readyState !== WebSocket.OPEN) return;
    const att = ws.deserializeAttachment() as Attachment;
    if (!att.exp && pastSignIn(message)) return ws.close(1009, "sign in first");
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(typeof message === "string" ? message : "");
      if (typeof msg !== "object" || msg === null) throw new Error("not an object");
    } catch {
      return ws.close(1007, "frames are JSON text");
    }
    const mac = this.meta("mac")!;

    // A Clerk token proves the owner; the signature over this socket's nonce proves the Mac.
    if (!att.exp) {
      const token = msg.type === "auth" ? await verifyToken(msg.token, this.env) : null;
      if (!token || token.user !== this.meta("owner")) return ws.close(4001, "unauthorized");
      if (!(await verifySig(this.meta("sign_pub")!, msg.sig, authMessage(mac, att.nonce)))) return ws.close(4001, "unauthorized");
      if (ws.readyState !== WebSocket.OPEN || !this.meta("owner")) return;
      ws.serializeAttachment({ ...att, exp: token.exp } satisfies Attachment);
      post(ws, JSON.stringify({ v: 1, type: "hello", mac }));
      for (const row of this.sql.exec<Row>("SELECT seq, type, id, peer, owner, ts, body FROM mail WHERE acked = 0 ORDER BY seq")) post(ws, frame(row));
      await this.schedule();
      return;
    }

    if (msg.type === "ack") {
      const seqs = Array.isArray(msg.seqs) ? msg.seqs.filter(Number.isSafeInteger).slice(0, MAILBOX_MAX) : [];
      // Acked mail keeps only its id, so a late resend is still recognised until it ages out.
      for (const seq of seqs) this.sql.exec("UPDATE mail SET acked = 1, body = NULL WHERE seq = ?", seq);
      return;
    }
    if (msg.type !== "mail") return reject(ws, "bad_type");
    const { to, id, body } = msg;
    if (typeof id !== "string" || !ULID.test(id)) return reject(ws, "bad_id");
    if (typeof to !== "string" || !MAC.test(to) || to === mac) return reject(ws, "bad_to", id);
    if (typeof body !== "string" || !body || body.length > MAIL_BODY_MAX) return reject(ws, "bad_body", id);
    const now = Date.now();
    const sent = (since: number) => this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM sent WHERE ts > ?", since).one().n;
    if (sent(now - 60_000) >= SEND_PER_MIN || sent(now - DAY_MS) >= SEND_PER_DAY) return reject(ws, "rate_limited", id);
    this.sql.exec("INSERT INTO sent (ts) VALUES (?)", now);
    const box = this.env.MAILBOX.get(this.env.MAILBOX.idFromName(to));
    const result = await box.deliver(mac, this.meta("owner")!, id, body);
    if (result !== "sent") return reject(ws, result, id);
    post(ws, JSON.stringify({ v: 1, type: "sent", id, to }));
  }

  /** Wakes for the earliest auth deadline, token expiry, or mail due to expire. */
  private async schedule() {
    let next = Infinity;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const att = ws.deserializeAttachment() as Attachment;
      next = Math.min(next, att.exp ?? att.deadline);
    }
    const oldest = this.meta("owner") && this.sql.exec<{ ts: number | null }>("SELECT min(ts) AS ts FROM mail").one().ts;
    if (oldest) next = Math.min(next, oldest + MAIL_MS);
    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (!att.exp && att.deadline <= now) ws.close(4001, "auth timeout");
      else if (att.exp && att.exp <= now) ws.close(4002, "token expired");
    }
    if (!this.meta("owner")) return;
    const cutoff = now - MAIL_MS;
    const lapsed = this.sql.exec<{ id: string; peer: string }>("SELECT id, peer FROM mail WHERE type = 'mail' AND acked = 0 AND ts <= ?", cutoff).toArray();
    const mac = this.meta("mac")!;
    for (const { id, peer } of lapsed) {
      try {
        await this.env.MAILBOX.get(this.env.MAILBOX.idFromName(peer)).expired(id, mac);
      } catch (e) {
        console.error(`mail: expiry notice failed: ${e instanceof Error ? e.name : "error"}`);
      }
    }
    this.sql.exec("DELETE FROM mail WHERE ts <= ?", cutoff);
    this.sql.exec("DELETE FROM sent WHERE ts <= ?", now - DAY_MS);
    await this.schedule();
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, "bye");
    } catch {
      // Already closed.
    }
  }
}

function frame(r: Row): string {
  return r.type === "mail"
    ? JSON.stringify({ v: 1, type: "mail", seq: r.seq, from: r.peer, owner: r.owner, id: r.id, ts: r.ts, body: r.body })
    : JSON.stringify({ v: 1, type: "expired", seq: r.seq, id: r.id, to: r.peer });
}

function post(ws: WebSocket, text: string) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(text);
  } catch {
    // Closed between the check and the send; the row is replayed when the Mac reconnects.
  }
}

function reject(ws: WebSocket, code: string, id?: string) {
  post(ws, JSON.stringify({ v: 1, type: "error", error: code, ...(id && { id }) }));
}

/** `/api/mail/*`: enrolling and removing Macs, grants, and each Mac's mailbox socket. */
export async function mail(request: Request, env: MailEnv, path: string): Promise<Response> {
  const method = request.method;
  const ws = path.match(/^\/macs\/([0-9a-f]{32})\/ws$/);
  if (ws) return env.MAILBOX.get(env.MAILBOX.idFromName(ws[1])).fetch(request);

  const token = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], env);
  if (!token) return error("unauthorized", 401);
  const user = token.user;
  const dir = env.DIRECTORY.get(env.DIRECTORY.idFromName(user));

  if (path === "/macs" && method === "POST") {
    const readB = await jsonWithin<Record<string, unknown>>(request);
    if (readB instanceof Response) return readB;
    const b = readB.body;
    if (!isKey(b?.sign_pub) || !isKey(b.box_pub)) return error("bad_key", 400);
    const name = typeof b.name === "string" ? cleanName(b.name) : "";
    if (!name) return error("bad_name", 400);
    if (!(await verifySig(b.sign_pub, b.sig, enrollMessage(user, b.sign_pub, b.box_pub)))) return error("bad_signature", 400);
    const r = await dir.enroll(user, { id: await macId(b.sign_pub), name, sign_pub: b.sign_pub, box_pub: b.box_pub });
    return "error" in r ? error(r.error, r.status) : json(r, 201);
  }
  if (path === "/macs" && method === "GET") return json({ macs: await dir.list() });
  let m = path.match(/^\/macs\/([0-9a-f]{32})$/);
  if (m && method === "GET") {
    // Another owner's Mac is visible only across a grant, either way (the grantor checks its grantee's
    // signatures), so ids can't be probed.
    const owner = await env.MAILBOX.get(env.MAILBOX.idFromName(m[1])).owner();
    const granted = owner && (owner === user || (await dir.granted(owner)) || (await env.DIRECTORY.get(env.DIRECTORY.idFromName(owner)).granted(user)));
    const mac = granted ? await env.DIRECTORY.get(env.DIRECTORY.idFromName(owner)).mac(m[1]) : null;
    return mac ? json({ id: mac.id, owner, name: mac.name, sign_pub: mac.sign_pub, box_pub: mac.box_pub }) : error("no_mac", 404);
  }
  if (m && method === "DELETE") return (await dir.revoke(m[1])) ? new Response(null, { status: 204 }) : error("no_mac", 404);

  if (path === "/grants" && method === "GET") return json({ grants: await dir.grants() });
  if (path === "/grants" && method === "POST") {
    const readB = await jsonWithin<Record<string, unknown>>(request);
    if (readB instanceof Response) return readB;
    const b = readB.body;
    const days = b?.days ?? 30;
    if (typeof b?.grantee !== "string" || !/^user_\w+$/.test(b.grantee) || b.grantee === user) return error("bad_grantee", 400);
    if (!Number.isSafeInteger(days) || (days as number) < 1 || (days as number) > GRANT_DAYS_MAX) return error("bad_days", 400);
    const expires = Date.now() + (days as number) * DAY_MS;
    await dir.grant(b.grantee, expires);
    return json({ grantee: b.grantee, expires }, 201);
  }
  m = path.match(/^\/grants\/(user_\w+)$/);
  if (m && method === "DELETE") return (await dir.ungrant(m[1])) ? new Response(null, { status: 204 }) : error("no_grant", 404);
  return error("not_found", 404);
}
